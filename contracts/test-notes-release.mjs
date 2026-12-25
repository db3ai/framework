import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { availablePort, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { assertNotesAgentCatalog } from './notes-agent-catalog.mjs';

const [cloudCheckout, goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
assert.ok(cloudCheckout && goCheckout && rustCheckout && !extra.length,
	'Usage: node contracts/test-notes-release.mjs CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL for a disposable MariaDB server.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
const host = database.hostname.replace(/^\[|\]$/g, '');
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && ['127.0.0.1', '::1', 'localhost'].includes(host),
	'Use a MariaDB listener on loopback.');
const { namespaceFor, renderAgentsList, renderBase, renderMigrate, renderProcesses, LAUNCHER_PATH } = await import(pathToFileURL(resolve(cloudCheckout, 'apps/deployments/agent/render.mjs')));
const { readAgentCatalog } = await import(pathToFileURL(resolve(cloudCheckout, 'apps/deployments/agent/agent.mjs')));
const { cwd: starter } = typescriptNotesProject();
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const webhook = JSON.parse(await readFile(new URL('fixtures/notes-webhooks.json', import.meta.url), 'utf8'));
const namespace = namespaceFor(webhook.definition.id);
const typescriptProfile = JSON.parse(await readFile(resolve(starter, 'db3.app.json'), 'utf8'));
const previousRustBinary = process.env.DB3_TEST_RUST_PREVIOUS_BINARY
	? resolve(process.env.DB3_TEST_RUST_PREVIOUS_BINARY)
	: undefined;
const expandedRustRelease = '0.1.5';
const attachmentBody = 'Private file from the earlier Notes release';
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-release-'));
const dbPort = Number(database.port || 3306);
const dbUser = decodeURIComponent(database.username);
const dbPassword = decodeURIComponent(database.password);
const admin = await createConnection({ host, port: dbPort, user: dbUser, password: dbPassword, connectTimeout: 5_000 }).catch(async error => {
	await rm(root, { recursive: true, force: true });
	throw error;
});

/** Adapts container-only paths and loopback resources to the local disposable environment. */
async function renderLocal(edition, schema, directory, number, port, { privateOrigin = false } = {}) {
	const origin = 'http://127.0.0.1:' + port;
	const webProcess = edition.profile.processes.find(process => process.kind === 'web');
	const appOrigin = privateOrigin ? `http://${webProcess.name}.${namespace}.svc.cluster.local:${webProcess.port}`
		: edition.localOrigin ? origin : 'https://notes-release.example.test';
	const release = {
		id: `${edition.id}-${number}`, number, namespace, image: `${edition.id}:${number}`,
		labels: {}, secrets: { DB_PASSWORD: dbPassword, APP_KEY: 'base64:' + Buffer.alloc(32, 7).toString('base64') },
		env: { APP_ORIGIN: appOrigin },
		profile: { ...edition.profile, processes: edition.profile.processes.map(process => process.kind === 'web' ? { ...process, port } : process) },
	};
	const base = renderBase(release);
	const config = base.find(object => object.kind === 'ConfigMap' && object.metadata.name === 'db3-env').data;
	const secret = base.find(object => object.kind === 'Secret' && object.metadata.name === 'db3-secrets').data;
	assert.equal(config.DB_HOST, 'mariadb');
	assert.equal(config.DB_CONNECTION, 'mariadb');
	assert.equal(config.HOST, '0.0.0.0');
	assert.equal(config.APP_ORIGIN, appOrigin);
	assert.equal(config.RELEASE, String(number));
	assert.equal(config.DB_PASSWORD, undefined);
	const launcher = resolve(directory, 'start.mjs');
	await mkdir(directory, { recursive: true });
	await writeFile(launcher, base.find(object => object.kind === 'ConfigMap' && object.metadata.name === 'db3-start').data['start.mjs']);
	const attachments = resolve(root, edition.id, 'files');
	const disks = config.DB3_STORAGE_DISKS ? JSON.parse(config.DB3_STORAGE_DISKS) : {};
	for (const disk of Object.values(disks)) disk.root = attachments;
	const env = {
		PATH: process.env.PATH, TMPDIR: directory,
		...config, DB_PASSWORD: Buffer.from(secret.DB_PASSWORD, 'base64').toString(), APP_KEY: Buffer.from(secret.APP_KEY, 'base64').toString(),
		DB_HOST: host, DB_PORT: String(dbPort), DB_USER: dbUser, DB_DATABASE: schema, HOST: '127.0.0.1',
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: attachments,
		DB3_STORAGE_DISKS: JSON.stringify(disks), STORAGE_PATH: attachments,
		DB3_NOTES_FLOW_FILE: resolve(root, 'workflow.json'), DB3_NOTES_WORKFLOW_WEBHOOKS: '1', ...webhook.settings,
	};
	/** Uses the command produced by the real renderers and substitutes paths mounted by the local fixture. */
	function processCommand(container, kind) {
		assert.equal(container.image, release.image);
		const [command, ...args] = container.command.map(argument => {
			if (argument === LAUNCHER_PATH) return launcher;
			if (argument === edition.executable) return edition.binary;
			if (argument === '/app/workflow.json') return env.DB3_NOTES_FLOW_FILE;
			return argument;
		});
		return { name: `${edition.id} release ${number} ${kind}`, cwd: edition.cwd, command, args,
			env: { ...env, DB3_QUEUES: kind === 'web' ? '' : '*' }, ready: edition.ready[kind] };
	}
	const migration = renderMigrate(release);
	const agents = renderAgentsList(release).spec.template.spec.containers[0];
	const deploy = renderProcesses(release).filter(object => object.kind === 'Deployment');
	const web = deploy.find(object => object.metadata.name === 'web').spec.template.spec.containers[0];
	const worker = deploy.find(object => object.metadata.name === 'worker').spec.template.spec.containers[0];
	assert.equal(web.readinessProbe.httpGet.port, 'http');
	assert.equal(worker.ports, undefined);
	return { origin, appOrigin, health: web.readinessProbe.httpGet.path, migrate: processCommand(migration.spec.template.spec.containers[0], 'migration'),
		web: processCommand(web, 'web'), worker: processCommand(worker, 'worker'), agents: processCommand(agents, 'agents') };
}

/** Runs the migration job and both runtime roles, then checks data through replacement and restart. */
async function verify(edition) {
	const hasPrevious = edition.id === 'rust' && previousRustBinary !== undefined;
	const schema = (hasPrevious ? 'db3_rust_demo_release_' : 'db3_notes_release_') + randomBytes(5).toString('hex');
	await admin.query('CREATE DATABASE ' + schema);
	const running = new Set();
	/** Tracks every fixture-owned child until its shutdown is confirmed. */
	async function launch(command) {
		const stop = await start(command);
		running.add(stop);
		return async () => {
			assert.equal((await stop()).code, 0, command.name);
			running.delete(stop);
		};
	}
	/** Applies one real rendered migration command to this release's isolated database. */
	function migrate(command) {
		prepare(command.name, command.command, command.args, command.cwd, command.env);
	}
	try {
		const previous = hasPrevious ? { ...edition, binary: previousRustBinary, localOrigin: true } : edition;
		const first = await renderLocal(previous, schema, resolve(root, edition.id, 'v1'), 1, await availablePort());
		if (edition.id === 'rust' && !hasPrevious) {
			const rejected = spawnSync(first.migrate.command, first.migrate.args, { cwd: first.migrate.cwd,
				env: { ...first.migrate.env, APP_ORIGIN: first.appOrigin + '/workspace' }, encoding: 'utf8', timeout: 15_000 });
			assert.equal(rejected.status, 1, rejected.error?.message ?? rejected.stderr);
			assert.match(rejected.stderr, /APP_ORIGIN/);
		}
		if (edition.executable) {
			const unprepared = spawnSync(first.web.command, first.web.args, { cwd: first.web.cwd, env: first.web.env, encoding: 'utf8', timeout: 15_000 });
			assert.equal(unprepared.status, 1, unprepared.error?.message ?? unprepared.stderr);
			assert.match(unprepared.stderr, /schema|migrat/i);
		}
		migrate(first.migrate);
		const roles = await Promise.allSettled([launch(first.web), launch(first.worker)]);
		for (const role of roles) if (role.status === 'rejected') throw role.reason;
		const [stopFirst, stopWorker] = roles.map(role => role.value);
		if (edition.id === 'go') assert.equal(await runtimeCount(schema, edition.id), 2);
		await request(first.origin, first.health, 200);
		if (edition.id === 'rust') {
			await request(first.origin, '/api/login', 401, { method: 'POST', requestOrigin: first.appOrigin,
				body: { email: 'demo@example.test', password: 'demo-workspace-password' } });
		}
		const { cookie, headers } = await request(first.origin, '/api/register', 201, { method: 'POST', body: fixture.owner, requestOrigin: first.appOrigin });
		assert.ok(cookie);
		if (first.appOrigin.startsWith('https:')) assert.match(headers.get('set-cookie') ?? '', /\bSecure\b/i);
		const { data } = await request(first.origin, '/api/notes', 201, { cookie, method: 'POST', body: fixture.note, requestOrigin: first.appOrigin });
		const path = '/api/notes/' + data.note.id;
		const attachment = hasPrevious ? null : await uploadAttachment(first, path, cookie);
		if (hasPrevious) {
			assert.equal(data.note.createdAt, undefined, 'the previous Rust Notes binary predates timestamps');
			assert.equal(await installedRustVersion(schema), '0.1.1');
		}
		const next = await renderLocal(edition, schema, resolve(root, edition.id, 'v2'), 2, await availablePort());
		verifyAgentListing(edition.id, next.agents);
		const rejected = spawnSync(next.migrate.command, next.migrate.args, { cwd: next.migrate.cwd,
			env: { ...next.migrate.env, DB_DATABASE: schema + '_missing' }, encoding: 'utf8', timeout: 15_000 });
		assert.ok(typeof rejected.status === 'number' && rejected.status !== 0, edition.id + ' accepted a missing migration target');
		assert.equal((await request(first.origin, path, 200, { cookie })).data.note.body, fixture.note.body);
		migrate(next.migrate);
		const retainedTitle = hasPrevious ? 'Edited by the previous Rust process after migration' : fixture.note.title;
		if (hasPrevious) {
			assert.equal(await installedRustVersion(schema), expandedRustRelease);
			const edit = await request(first.origin, path, 200, { method: 'PATCH', cookie, body: { title: retainedTitle }, requestOrigin: first.appOrigin });
			assert.equal(edit.data.note.title, retainedTitle);
			assert.equal(edit.data.note.updatedAt, undefined);
		}
		if (edition.id === 'go' || edition.id === 'rust') {
			const before = await runtimeCount(schema, edition.id);
			const badKey = spawnSync(next.web.command, next.web.args, { cwd: next.web.cwd,
				env: { ...next.web.env, APP_KEY: 'base64:invalid' }, encoding: 'utf8', timeout: 15_000 });
			assert.equal(badKey.status, 1, badKey.error?.message ?? badKey.stderr);
			assert.match(badKey.stderr, /key/i);
			assert.equal(await runtimeCount(schema, edition.id), before, 'failed startup must release its runtime marker');
		}
		const nextRoles = await Promise.allSettled([launch(next.web), launch(next.worker)]);
		for (const role of nextRoles) if (role.status === 'rejected') throw role.reason;
		const [stopNext, stopNextWorker] = nextRoles.map(role => role.value);
		if (edition.id === 'go') assert.equal(await runtimeCount(schema, edition.id), 4);
		const health = await request(next.origin, next.health, 200);
		assert.equal((await request(next.origin, path, 200, { cookie })).data.note.body, fixture.note.body);
		if (attachment) await verifyAttachment(next, attachment, cookie);
		if (edition.id === 'rust') {
			assert.equal(health.data.checks.database.status, 'ok');
			await verifyHostedRust(next, cookie);
		}
		let newerNote;
		if (hasPrevious) {
			const old = (await request(next.origin, path, 200, { cookie })).data.note;
			assert.equal(old.title, retainedTitle);
			assert.equal(old.createdAt, null);
			assert.equal(old.updatedAt, null);
			newerNote = (await request(next.origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note, requestOrigin: next.appOrigin })).data.note;
			assert.match(newerNote.createdAt, /T\d\d:\d\d:\d\d\.\d{3}Z$/);
			assert.match(newerNote.updatedAt, /T\d\d:\d\d:\d\d\.\d{3}Z$/);
		}
		await stopFirst();
		await stopWorker();
		await stopNext();
		await stopNextWorker();
		if (edition.id === 'go') assert.equal(await runtimeCount(schema, edition.id), 0);
		const stopPrevious = await launch(first.web);
		assert.equal((await request(first.origin, path, 200, { cookie })).data.note.title, retainedTitle);
		if (attachment) await verifyAttachment(first, attachment, cookie);
		if (newerNote) {
			const stopPreviousWorker = await launch(first.worker);
			assert.equal((await request(first.origin, '/api/notes/' + newerNote.id, 200, { cookie })).data.note.title, newerNote.title);
			assert.equal(await installedRustVersion(schema), expandedRustRelease);
			await stopPreviousWorker();
			process.stdout.write(`rust Notes proved binary rollback from ${expandedRustRelease} to 0.1.1 on the same expanded schema\n`);
		}
		await stopPrevious();
		const privateRelease = await renderLocal(edition, schema, resolve(root, edition.id, 'private'), 3, await availablePort(), { privateOrigin: true });
		const stopPrivate = await launch(privateRelease.web);
		await verifyPrivateSignIn(privateRelease, path);
		await stopPrivate();
		process.stdout.write(`${edition.id} Notes passed rendered migration, web and worker startup, data retention, private Cloud sign-in and agent discovery\n`);
	} finally {
		try {
			const exits = await Promise.allSettled([...running].map(stop => stop()));
			for (const exit of exits) if (exit.status === 'rejected') throw exit.reason;
		} finally {
			await admin.query('DROP DATABASE ' + schema);
		}
	}
}

/** Saves a file through the first release using its configured private storage. */
async function uploadAttachment(release, notePath, cookie) {
	const collection = notePath + '/attachments';
	const reply = await fetch(release.origin + collection, {
		method: 'POST', headers: { Origin: release.appOrigin, Cookie: cookie, 'Content-Type': 'application/octet-stream',
			'X-Filename': 'release.txt' },
		body: attachmentBody, signal: AbortSignal.timeout(8_000),
	});
	assert.equal(reply.status, 201, await reply.clone().text());
	const { attachment } = await reply.json();
	assert.ok(attachment.id);
	return collection + '/' + attachment.id;
}

/** Reads the original private bytes through the rendered release's web role. */
async function verifyAttachment(release, path, cookie) {
	const reply = await fetch(release.origin + path, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(8_000) });
	assert.equal(reply.status, 200);
	assert.equal(await reply.text(), attachmentBody);
}

/** Executes the exact release listing command without application configuration. */
function verifyAgentListing(edition, command) {
	const result = spawnSync(command.command, command.args, {
		cwd: command.cwd, encoding: 'utf8', timeout: 30_000,
		env: { PATH: process.env.PATH, TMPDIR: command.env.TMPDIR, APP_ORIGIN: 'invalid', DB_HOST: 'example.invalid', DB_PORT: '0' },
	});
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	assertNotesAgentCatalog(edition, result.stdout, readAgentCatalog);
}

/** Verifies the private Cloud origin, usable session cookie and sign-out through the real web role. */
async function verifyPrivateSignIn(release, notePath) {
	const body = { email: fixture.owner.email, password: fixture.owner.password };
	await request(release.origin, release.health, 200);
	await request(release.origin, '/api/login', 403, { method: 'POST', body, requestOrigin: 'https://notes-release.example.test' });
	const { cookie, headers } = await request(release.origin, '/api/login', 200, { method: 'POST', body, requestOrigin: release.appOrigin });
	assert.ok(cookie);
	assert.match(headers.get('set-cookie') ?? '', /\bHttpOnly\b/i);
	assert.doesNotMatch(headers.get('set-cookie') ?? '', /\bSecure\b/i);
	assert.equal((await request(release.origin, notePath, 200, { cookie })).data.note.body, fixture.note.body);
	const logout = await request(release.origin, '/api/logout', 200, { method: 'POST', cookie, requestOrigin: release.appOrigin });
	assert.match(logout.headers.get('set-cookie') ?? '', /\bHttpOnly\b/i);
	assert.doesNotMatch(logout.headers.get('set-cookie') ?? '', /\bSecure\b/i);
	await request(release.origin, notePath, 401, { cookie });
}

/** Checks the hosted sign-in surface and origin policy through the prepared Rust process. */
async function verifyHostedRust(release, cookie) {
	const page = await fetch(release.origin, { signal: AbortSignal.timeout(5_000) });
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /autocomplete="current-password"/);
	assert.doesNotMatch(html, /Enter demo workspace/);
	const credentials = { email: fixture.owner.email, password: fixture.owner.password };
	await request(release.origin, '/api/login', 403, { method: 'POST', body: credentials, requestOrigin: release.origin });
	for (const origin of [undefined, release.origin]) {
		const headers = { Cookie: cookie, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) };
		const rejected = await fetch(release.origin + '/demo/note/create', {
			method: 'POST', headers, body: JSON.stringify(fixture.note), signal: AbortSignal.timeout(5_000),
		});
		assert.equal(rejected.status, 403);
		await rejected.text();
	}
	for (const path of ['/api/login', '/demo/session/create']) {
		const login = await request(release.origin, path, 200, { method: 'POST', body: credentials, requestOrigin: release.appOrigin });
		assert.match(login.headers.get('set-cookie') ?? '', /\bSecure\b/i);
		assert.match(login.headers.get('set-cookie') ?? '', /\bHttpOnly\b/i);
	}
}

/** Reads the schema release held by this disposable Rust application. */
async function installedRustVersion(schema) {
	const [rows] = await admin.query('SELECT version FROM `' + schema + '`.db3_apps WHERE owner=?', ['demo']);
	assert.equal(rows.length, 1);
	return rows[0].version;
}

/** Counts the native process registrations in this fixture's isolated release database. */
async function runtimeCount(schema, edition) {
	const table = edition === 'go' ? 'db3_go_app_runtimes' : 'db3_app_runtimes';
	const [rows] = await admin.query('SELECT COUNT(*) AS total FROM `' + schema + '`.`' + table + '`');
	return rows[0].total;
}

try {
	const go = resolve(goCheckout);
	const rust = resolve(rustCheckout);
	const { go: goBin, rust: rustBin } = notesFixtureBinaries(go, rust, root, { rustDefaults: true });
	const goCommand = '/app/db3-notes';
	const rustCommand = '/app/db3-demo';
	const goWorkflow = ['-workflow', '/app/workflow.json', '-workflow-webhooks'];
	const goProfile = JSON.parse(await readFile(resolve(go, 'db3.app.json'), 'utf8'));
	const rustProfile = JSON.parse(await readFile(resolve(rust, 'db3.app.json'), 'utf8'));
	assert.equal(rustProfile.build.dockerfile, 'Dockerfile');
	assert.ok(rustProfile.env.required.includes('APP_ORIGIN'));
	assert.ok((await readFile(resolve(rust, rustProfile.build.dockerfile), 'utf8')).includes('USER 1000:1000'));
	const goWeb = goProfile.processes.find(process => process.name === 'web');
	await writeFile(resolve(root, 'workflow.json'), JSON.stringify(webhook.definition));
	prepare('TypeScript Notes build', 'npm', ['run', 'build'], starter);
	const editions = [
		{ id: 'typescript', name: 'TypeScript', cwd: starter, profile: { ...typescriptProfile,
			processes: [...typescriptProfile.processes, { name: 'worker', kind: 'worker', script: 'queue', args: ['queue:work'] }],
		}, ready: { web: 'DB3 API ready.', worker: 'Worker started' } },
		{ id: 'go', name: 'Go', cwd: go, binary: goBin, executable: goCommand,
			profile: { ...goProfile, database: { ...goProfile.database, migrate: [...goProfile.database.migrate, ...goWorkflow] }, processes: [
				{ ...goWeb, command: [...goWeb.command, '-role=web', ...goWorkflow] },
				{ name: 'worker', kind: 'worker', command: [...goWeb.command, '-role=worker', ...goWorkflow] },
			] },
			ready: { web: 'db3 Go Notes ready at', worker: 'db3 Go Notes worker ready' } },
		{ id: 'rust', name: 'Rust', cwd: rust, binary: rustBin, executable: rustCommand,
			profile: rustProfile, ready: { web: 'db3 Rust demo ready at', worker: 'db3 Rust Notes worker ready' } },
	];
	for (const edition of editions) await verifyCompatibilityCase('cloud.release-roles.v1', edition.name, () => verify(edition));
} finally {
	try { await admin.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
