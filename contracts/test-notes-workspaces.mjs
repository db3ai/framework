import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as sendHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import WebSocket from 'ws';
import {
	availablePort, bounded, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase,
} from './notes-process-fixture.mjs';
import { verifyMergedWorkspaceFiles, verifyRestartedWorkspaceFiles, writeWorkspaceFiles } from './notes-workspace-files.mjs';

const [goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !extra.length, 'Supply the Go and Rust Notes projects.');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Use a disposable loopback MariaDB target.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1');
const input = JSON.parse(await readFile(new URL('fixtures/app-plugins-v1.json', import.meta.url), 'utf8'));
const online = JSON.parse(await readFile(new URL('fixtures/app-management-v1.json', import.meta.url), 'utf8'));
const { workspace: navigation } = JSON.parse(await readFile(new URL('fixtures/app-navigation-v1.json', import.meta.url), 'utf8'));
assert.equal(input.version, 1);
assert.equal(online.version, 1);
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-workspaces-'));
const plugin = 'workspace_notes';
const directory = '/api/note-workspaces';
const cataloguePath = '/api/apps';
const user = decodeURIComponent(database.username);
const password = decodeURIComponent(database.password);
const port = Number(database.port || 3306);
let admin;

/** Runs a complete scoped access case through the edition's shipped CLI and web entry points. */
async function exercise(edition) {
	const schema = 'db3_notes_scope_' + randomBytes(8).toString('hex');
	const files = resolve(root, edition.name);
	await mkdir(files);
	const workspaceDisk = resolve(files, 'workspace-files');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const url = new URL(database);
	url.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'development', DB_CONNECTION: 'mariadb', DATABASE_URL: url.toString(),
		DB3_DEMO_DATABASE_URL: url.toString(), DB3_DATABASE_DSN: `${user}:${password}@tcp(127.0.0.1:${port})/${schema}?parseTime=true`,
		APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: new URL(origin).port,
		APPS_MANAGE_ONLINE: 'false', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: files,
		DB3_NOTES_FILES: resolve(files, 'attachments'), OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		DB3_NOTES_DISK: 'workspace-files', DB3_STORAGE_DISKS: JSON.stringify({ 'workspace-files': { driver: 'local', root: workspaceDisk } }),
		GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '', DB3_DEMO_AI_MODE: 'simulated',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_RECOVERY_PROVIDER: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	/** Runs an offline operation using only the disposable scope database. */
	function maintenance(command, args) {
		prepare(edition.name + ' workspace maintenance', command ?? edition.command, args, edition.cwd, env);
	}
	/** Confirms graceful exit before selecting the next role or dropping the fixture schema. */
	async function stopWeb() {
		if (!stop) return;
		const active = stop;
		stop = undefined;
		assert.equal((await active()).code, 0);
	}
	try {
		maintenance(edition.migration.command, edition.migration.args);
		if (edition.name === 'Rust') {
			await admin.query('ALTER TABLE ??.db3_apps DROP COLUMN public_description', [schema]);
			await admin.execute(
				'INSERT INTO ' + schema + '.db3_apps (owner,version,api_version,state,required_apps,optional_apps) VALUES (?,?,?,?,?,?)',
				['legacy_labels', '1.2.0', 2, 'uninstalled', '{}', '{}'],
			);
		}
		const offline = edition.name === 'TypeScript'
			? ['npm', ['--silent', 'run', 'db3', '--', 'apps:list', '--json']]
			: [edition.command, ['apps:list', '--json']];
		const listed = spawnSync(offline[0], offline[1], { cwd: edition.cwd, env, encoding: 'utf8', timeout: 30_000 });
		assert.equal(listed.status, 0, listed.stderr);
		const entries = JSON.parse(listed.stdout);
		assert.deepEqual(catalogueEntry(entries), expectedWorkspace('available', false, null));
		if (edition.name === 'Rust') {
			const retained = entries.find(app => app.manifest.id === 'legacy_labels');
			assert.deepEqual(retained, {
				manifest: { id: 'legacy_labels', name: 'legacy_labels', version: '1.2.0', apiVersion: 2 },
				registered: false, state: 'uninstalled', ready: false, installedVersion: '1.2.0',
				models: [], routes: [], jobs: [], schedules: [],
			});
		}
		stop = await start({ ...edition, env });
		await request(origin, cataloguePath, 401);
		await request(origin, directory, 401);
		await request(origin, directory, 401, { method: 'POST', body: { name: input.workspace.name } });
		const owner = await register(origin, 'owner');
		const other = await register(origin, 'other');
		assert.deepEqual(await catalogue(origin, owner, false), expectedWorkspace('available', false, null));
		const workspace = await createWorkspace(origin, owner, input.workspace.name);
		const sibling = await createWorkspace(origin, owner, input.workspace.sibling);
		const foreign = await createWorkspace(origin, other, 'Private workspace');
		const owned = await request(origin, directory, 200, { cookie: owner });
		assert.deepEqual(owned.data.workspaces, [
			{ id: sibling, name: input.workspace.sibling },
			{ id: workspace, name: input.workspace.name },
		]);
		assert.match(owned.headers.get('cache-control'), /no-store/);
		const first = directory + '/' + workspace;
		const second = directory + '/' + sibling;
		const third = directory + '/' + foreign;
		await request(origin, first + '/plugin', 404, { cookie: owner });
		const files = await writeWorkspaceFiles(origin, [first, second, third], owner, other);

		await stopWeb();
		maintenance(edition.apps.command, [...edition.apps.prefix, 'apps:install', plugin]);
		stop = await start({ ...edition, env });
		assert.deepEqual(await catalogue(origin, owner, false), expectedWorkspace('enabled', true));
		const { data: initial } = await request(origin, first + '/plugin', 200, { cookie: owner });
		assert.deepEqual(initial, { appId: plugin, scope: { type: 'organization', id: workspace }, active: false });
		assert.deepEqual((await request(origin, first + '/app-navigation', 200, { cookie: owner })).data, { apps: [], unavailable: [] });
		await request(origin, first + '/app-navigation', 404, { cookie: other });
		await request(origin, first + '/plugin', 404, { method: 'PUT', cookie: other, body: { active: true } });
		await request(origin, first + '/plugin', 400, { method: 'PUT', cookie: owner, body: { active: 'true' } });
		await request(origin, first + '/plugin', 400, { method: 'PUT', cookie: owner, body: { active: true, actorId: 'other' } });
		await request(origin, first + '/memo', 404, { cookie: owner });
		const { data: enabled } = await request(origin, first + '/plugin', 200, { method: 'PUT', cookie: owner, body: { active: true } });
		assert.deepEqual(enabled, { ...initial, active: true });
		const activeNavigation = await request(origin, first + '/app-navigation', 200, { cookie: owner });
		assert.deepEqual(activeNavigation.data, {
			apps: [{ appId: navigation.appId, name: 'Workspace Notes', items: [navigation.navigation] }], unavailable: [],
		});
		assert.match(activeNavigation.headers.get('cache-control'), /no-store/);
		assert.deepEqual((await request(origin, second + '/app-navigation', 200, { cookie: owner })).data, { apps: [], unavailable: [] });
		assert.deepEqual((await request(origin, '/api/app-navigation', 200, { cookie: owner })).data, { apps: [], unavailable: [] });
		await request(origin, first + '/memo', 400, { method: 'PUT', cookie: owner, body: { text: 42 } });
		await request(origin, first + '/memo', 200, { method: 'PUT', cookie: owner, body: { text: input.workspace.memo } });
		await request(origin, first + '/memo', 404, { cookie: other });
		await request(origin, second + '/memo', 404, { cookie: owner });
		await request(origin, third + '/memo', 404, { cookie: other });
		await request(origin, third + '/plugin', 200, { method: 'PUT', cookie: other, body: { active: true } });
		await request(origin, third + '/memo', 200, { method: 'PUT', cookie: other, body: { text: 'Retained through account merge' } });

		await stopWeb();
		stop = await start({ ...edition, env });
		await verifyRestartedWorkspaceFiles(origin, owner, files, { admin, schema, edition: edition.name, root: workspaceDisk });
		assert.deepEqual((await request(origin, first + '/plugin', 200, { cookie: owner })).data, enabled);
		assert.deepEqual((await request(origin, first + '/memo', 200, { cookie: owner })).data, { text: input.workspace.memo });
		await request(origin, first + '/plugin', 200, { method: 'PUT', cookie: owner, body: { active: false } });
		await request(origin, first + '/memo', 404, { cookie: owner });
		assert.deepEqual((await request(origin, first + '/app-navigation', 200, { cookie: owner })).data, { apps: [], unavailable: [] });
		await request(origin, first + '/plugin', 200, { method: 'PUT', cookie: owner, body: { active: true } });
		assert.deepEqual((await request(origin, first + '/memo', 200, { cookie: owner })).data, { text: input.workspace.memo });

		await request(origin, third + '/memo', 404, { cookie: owner });
		const sourceToken = decodeURIComponent(other.slice(other.indexOf('=') + 1));
		await request(origin, '/api/account/merge', 200, {
			method: 'POST', cookie: owner, authorization: 'Bearer ' + sourceToken, body: { confirm: true },
		});
		assert.deepEqual((await request(origin, third + '/memo', 200, { cookie: owner })).data, { text: 'Retained through account merge' });
		await request(origin, third + '/memo', 401, { cookie: other });
		await verifyMergedWorkspaceFiles(origin, owner, other, files);

		await stopWeb();
		maintenance(edition.apps.command, [...edition.apps.prefix, 'apps:uninstall', plugin]);
		stop = await start({ ...edition, env });
		assert.deepEqual(await catalogue(origin, owner, false), expectedWorkspace('uninstalled', false));
		await request(origin, first + '/plugin', 404, { cookie: owner });
		await request(origin, first + '/memo', 404, { cookie: owner });
		await stopWeb();
		maintenance(edition.apps.command, [...edition.apps.prefix, 'apps:install', plugin]);
		stop = await start({ ...edition, env });
		assert.deepEqual((await request(origin, first + '/memo', 200, { cookie: owner })).data, { text: input.workspace.memo });
		console.log(edition.name + ' Notes passed scoped activation, account and sibling isolation, restart, merge and retained-data reinstall.');
		console.log(edition.name + ' Notes passed stable private file links, pinned bytes, revision deletion, restart and workspace ownership transfer.');

		const { data: { user: administrator } } = await request(origin, '/api/me', 200, { cookie: owner });
		assert.match(administrator.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
		const accounts = edition.name === 'Go' ? 'db3_go_users' : 'users';
		const sessions = edition.name === 'Go' ? 'db3_go_sessions' : 'auth_tokens';
		const issuedAt = edition.name === 'Go' ? 'issued_at' : 'created_at';
		await stopWeb();
		const managed = { ...edition, env: {
			...env, APPS_MANAGE_ONLINE: 'true', APP_ADMIN_USER_ID: administrator.id, APP_ADMIN_EMAIL: administrator.email,
		} };
		await assert.rejects(start(managed), /provisioned, verified administrator/i);
		await admin.query(`UPDATE ${schema}.${accounts} SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?`, [administrator.id]);
		stop = await start(managed);
		await verifyOnline(origin, first, owner, edition.name !== 'TypeScript', async () => {
			await admin.query(`UPDATE ${schema}.${sessions} SET ${issuedAt}=CURRENT_TIMESTAMP - INTERVAL 16 MINUTE WHERE user_id=?`, [administrator.id]);
		});
		console.log(edition.name + ' Notes passed online administration, same-origin and fresh-session checks, and retained workspace data.');
	} finally {
		try { await stopWeb(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

/** Finds the same feature in command output and in authenticated responses. */
function catalogueEntry(apps) {
	const item = apps.find(app => app.manifest.id === plugin);
	assert.ok(item, 'The catalogue contains Workspace Notes');
	return item;
}

/** Uses one fixture for the compiled feature and its changing durable and runtime state. */
function expectedWorkspace(state, ready, installedVersion = '1.0.0') {
	return { ...online.workspaceCatalogue, state, ready, installedVersion };
}

/** Checks read access, current management eligibility and the viewer-specific cache policy. */
async function catalogue(origin, cookie, canManage) {
	const result = await request(origin, cataloguePath, 200, { cookie });
	assert.match(result.headers.get('cache-control'), /no-store/);
	assert.equal(result.data.canManage, canManage);
	return catalogueEntry(result.data.apps);
}

/** Exercises all four administration actions through a single running web listener. */
async function verifyOnline(origin, workspace, administrator, checkWebSocketDrain, ageSession) {
	const endpoint = `/api/app-management/${plugin}/`;
	const method = 'POST';
	await request(origin, endpoint + online.action, online.status.anonymous, { method });
	const unrelated = await register(origin, 'unrelated');
	await catalogue(origin, unrelated, false);
	await catalogue(origin, administrator, true);
	await request(origin, endpoint + online.action, online.status.forbidden, { method, cookie: unrelated });
	await request(origin, endpoint + online.action, online.status.forbidden, { method, cookie: administrator, requestOrigin: 'https://unrelated.example.test' });
	await request(origin, endpoint + 'rollback', online.status.unknownAction, { method, cookie: administrator });
	await ageSession();
	await catalogue(origin, administrator, false);
	await request(origin, endpoint + online.action, online.status.forbidden, { method, cookie: administrator });
	const { cookie } = await request(origin, '/api/login', 200, {
		method, body: { email: 'owner@example.test', password: 'separate-test-password' },
	});
	assert.ok(cookie);
	await catalogue(origin, cookie, true);
	const connection = checkWebSocketDrain ? await connectNotesSocket(origin, cookie) : null;
	const closed = connection && once(connection, 'close');
	try {
		for (const { action, state, ready } of online.notes) {
			const { data } = action === 'disable' && closed
				? await changeWhileDraining(origin, endpoint, cookie, closed)
				: await request(origin, endpoint + action, 200, { method, cookie });
		assert.deepEqual(catalogueEntry(data.apps), expectedWorkspace(state, ready));
		assert.deepEqual(await catalogue(origin, cookie, true), expectedWorkspace(state, ready));
			const { data: result } = await request(origin, workspace + '/memo', ready ? 200 : online.status.unavailable, { cookie });
			if (ready) assert.deepEqual(result, { text: input.workspace.memo });
			await request(origin, workspace + '/memo', online.status.unavailable, { cookie: unrelated });
			if (action === 'disable' && closed) {
				const replacement = await connectNotesSocket(origin, cookie);
				replacement.terminate();
			}
		}
	} finally {
		connection?.terminate();
	}
}

/** Keeps a request admitted during the change and observes both public admission gates. */
async function changeWhileDraining(origin, endpoint, cookie, closed) {
	const method = 'POST';
	const body = JSON.stringify({ name: 'Workspace created during the drain' });
	const held = sendHttp(origin + directory, {
		method, headers: { Origin: origin, Cookie: cookie, Expect: '100-continue',
			'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
	});
	const response = once(held, 'response');
	response.catch(() => {});
	try {
		const admitted = once(held, 'continue');
		held.flushHeaders();
		await bounded(admitted, 6_000, 'initial workspace request admission');
		const change = request(origin, endpoint + 'disable', 200, { method, cookie });
		change.catch(() => {});
		assert.equal((await bounded(closed, 6_000, 'managed socket drain'))[0], 1001);
		await request(origin, '/api/me', online.status.draining, { cookie });
		await request(origin, cataloguePath, online.status.draining, { cookie });
		await request(origin, endpoint + online.action, online.status.competing, { method, cookie });
		held.end(body);
		const [finished] = await bounded(response, 6_000, 'admitted workspace request completes');
		finished.resume();
		assert.equal(finished.statusCode, 201);
		return await change;
	} finally {
		held.destroy();
	}
}

/** Opens a real authenticated connection to the Notes transport and waits for readiness. */
async function connectNotesSocket(origin, cookie) {
	const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/ws/notes', {
		origin, headers: { Cookie: cookie }, handshakeTimeout: 5_000,
	});
	try {
		await bounded(once(socket, 'open'), 6_000, 'management socket upgrade');
		const ready = once(socket, 'message');
		socket.send(JSON.stringify({ type: 'authenticate', token: 'cookie-authentication' }));
		const [message] = await bounded(ready, 6_000, 'management socket authentication');
		assert.equal(JSON.parse(message.toString()).type, 'ready');
		return socket;
	} catch (error) {
		socket.terminate();
		throw error;
	}
}

/** Registers a real test-only account and returns its session cookie. */
async function register(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name, email: `${name}@example.test`, password: 'separate-test-password' },
	});
	assert.ok(cookie);
	return cookie;
}

/** Creates an owned workspace through the public Notes API. */
async function createWorkspace(origin, cookie, name) {
	const { data } = await request(origin, directory, 201, { method: 'POST', cookie, body: { name } });
	assert.equal(data.workspace.name, name);
	assert.match(data.workspace.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	return data.workspace.id;
}

try {
	admin = await createConnection({ host: database.hostname, port, user, password, connectTimeout: 5000 });
	for (const edition of notesWebRoles(go, rust, notesFixtureBinaries(go, rust, root))) {
		const apps = edition.name === 'TypeScript' ? { command: 'npm', prefix: ['run', 'db3', '--'] } : { prefix: [] };
		await verifyCompatibilityCase('auth.workspace-feature-scope.v1', edition.name, () => exercise({ ...edition, apps }));
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
