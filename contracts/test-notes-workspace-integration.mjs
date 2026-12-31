import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { availablePort, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { startLoopbackMail } from './loopback-mail.mjs';

const [goCheckout, rustCheckout, ...argumentsAfterCheckouts] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && argumentsAfterCheckouts.length === 0,
	'Supply the Go and Rust Notes checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(database.hostname === '127.0.0.1' && ['mariadb:', 'mysql:'].includes(database.protocol),
	'Use a disposable loopback MariaDB.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-workspace-integration-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { cwd: starter } = typescriptNotesProject();
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-integration-'));
const login = decodeURIComponent(database.username);
const password = decodeURIComponent(database.password);
const dbPort = Number(database.port || 3306);
const directory = '/api/note-workspaces';
let admin;

/** Signs in a disposable password account through the public Notes entry point. */
async function register(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: email.split('@')[0], email, password: 'separate-integration-password' },
	});
	assert.ok(cookie);
	return cookie;
}

/** Creates a named workspace and returns its API path. */
async function createWorkspace(origin, cookie, name) {
	const { data } = await request(origin, directory, 201, { method: 'POST', cookie, body: { name } });
	assert.equal(data.workspace.name, name);
	return directory + '/' + data.workspace.id;
}

/** Loads the protected database value for equality checks without logging it. */
async function storedSettings(schema, workspace) {
	const id = workspace.split('/').pop();
	const [[row]] = await admin.query('SELECT integration_settings FROM ??.notes_workspaces WHERE id=?', [schema, id]);
	assert.ok(row);
	return row.integration_settings;
}

/** Verifies the same authenticated workflow against the edition's real Notes process and models. */
async function exercise(edition) {
	const authorization = [];
	const from = 'Notes <notes@example.test>';
	const provider = await startLoopbackMail('resend', message => {
		assert.deepEqual(message, { from, to: [fixture.owner], subject: 'Workspace memo', text: fixture.memo });
	}, (header, key) => {
		assert.ok(header === 'Bearer ' + fixture.initialKey || header === 'Bearer ' + fixture.rotatedKey);
		assert.equal(key, null);
		authorization.push(header);
	});
	const schema = 'db3_notes_integration_' + randomBytes(7).toString('hex');
	let created = false;
	let stop;
	try {
		const files = resolve(root, edition.name);
		await mkdir(files);
		const logFile = resolve(files, 'requests.jsonl');
		const port = await availablePort();
		const origin = 'http://127.0.0.1:' + port;
		const url = new URL(database);
		url.pathname = '/' + schema;
		const env = {
			...process.env, DATABASE_URL: url.href, DB_CONNECTION: 'mariadb',
			DB3_DEMO_DATABASE_URL: url.href, DB3_DATABASE_DSN: `${login}:${password}@tcp(127.0.0.1:${dbPort})/${schema}?parseTime=true`,
			HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
			APP_KEY: 'base64:' + randomBytes(32).toString('base64'), NODE_ENV: 'development',
			DB3_DEMO_DATA_ROOT: files, DB3_NOTES_FILES: resolve(files, 'attachments'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
			DB3_NOTES_INTEGRATION_FROM: from, DB3_NOTES_INTEGRATION_BASE_URL: provider.env.RESEND_BASE_URL,
			PLATFORM_LOG_FILE: logFile, PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json',
			PLATFORM_QUERY_MONITOR: 'off', PLATFORM_LOG_DEVTOOLS: '0', PLATFORM_DEVTOOLS_EVENTS_URL: '',
			OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
			DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', MAIL_TRANSPORT: 'file',
			RESEND_API_KEY: '', MAILGUN_API_KEY: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
			APPS_MANAGE_ONLINE: 'false', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
			GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '', QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database',
			QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
			DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		};
		delete env.DB3_NOTES_FLOW_FILE;
		await admin.query('CREATE DATABASE ??', [schema]);
		created = true;
		prepare(edition.name + ' Notes migration', edition.migrate.command ?? edition.command, edition.migrate.args, edition.cwd, env);
		prepare(edition.name + ' Workspace Notes installation', edition.apps.command ?? edition.command,
			[...edition.apps.prefix, 'apps:install', 'workspace_notes'], edition.cwd, env);

		stop = await start({ ...edition, env });
		const cookie = await register(origin, fixture.owner);
		const other = await register(origin, fixture.other);
		const workspace = await createWorkspace(origin, cookie, fixture.workspace);
		const sibling = await createWorkspace(origin, cookie, fixture.sibling);
		const settings = workspace + '/integration';
		const send = settings + '/send-memo';
		await request(origin, settings, 401);
		await request(origin, settings, 404, { cookie });
		await request(origin, workspace + '/plugin', 200, { method: 'PUT', cookie, body: { active: true } });
		await request(origin, sibling + '/plugin', 200, { method: 'PUT', cookie, body: { active: true } });
		assert.deepEqual((await request(origin, settings, 200, { cookie })).data, { configured: false });
		await request(origin, settings, 404, { cookie: other });
		await request(origin, settings, 404, { method: 'PUT', cookie: other, body: { apiKey: fixture.initialKey } });
		await request(origin, send, 404, { method: 'POST', cookie: other });
		await request(origin, settings, 403, {
			method: 'PUT', cookie, requestOrigin: 'https://unrelated.example.test', body: { apiKey: fixture.initialKey },
		});
		await request(origin, send, 409, { method: 'POST', cookie });
		for (const body of [{}, { apiKey: fixture.initialKey, owner: fixture.other }, { apiKey: 'invalid\n' }]) {
			await request(origin, settings, 400, { method: 'PUT', cookie, body });
		}
		const saved = await request(origin, settings, 200, { method: 'PUT', cookie, body: { apiKey: fixture.initialKey } });
		assert.deepEqual(saved.data, { configured: true });
		assert.match(saved.headers.get('cache-control'), /no-store/);
		assert.deepEqual((await request(origin, sibling + '/integration', 200, { cookie })).data, { configured: false });
		const initial = await storedSettings(schema, workspace);
		assert.ok(initial.startsWith('security:1:aes-256-gcm:') && !initial.includes(fixture.initialKey));
		await request(origin, send, 409, { method: 'POST', cookie });
		await request(origin, workspace + '/memo', 200, { method: 'PUT', cookie, body: { text: fixture.memo } });
		assert.ok(await storedSettings(schema, workspace) === initial, 'ordinary memo updates preserve encrypted settings');
		assert.deepEqual((await request(origin, send, 202, { method: 'POST', cookie })).data, { accepted: true });
		await request(origin, settings, 200, { method: 'PUT', cookie, body: { apiKey: fixture.rotatedKey } });
		const rotated = await storedSettings(schema, workspace);
		assert.ok(rotated !== initial && !rotated.includes(fixture.rotatedKey), 'the application reseals a replacement key');

		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...edition, env });
		const masked = await request(origin, settings, 200, { cookie });
		assert.deepEqual(masked.data, { configured: true });
		await request(origin, workspace + '/plugin', 200, { method: 'PUT', cookie, body: { active: false } });
		await request(origin, send, 404, { method: 'POST', cookie });
		await request(origin, workspace + '/plugin', 200, { method: 'PUT', cookie, body: { active: true } });
		assert.deepEqual((await request(origin, send, 202, { method: 'POST', cookie })).data, { accepted: true });
		await request(origin, sibling + '/memo', 200, { method: 'PUT', cookie, body: { text: fixture.memo } });
		await admin.query('UPDATE ??.notes_workspaces SET integration_settings=? WHERE id=?', [schema, rotated, sibling.split('/').pop()]);
		assert.deepEqual((await request(origin, sibling + '/integration/send-memo', 409, { method: 'POST', cookie })).data, {
			message: 'Configure the workspace integration first.',
		});
		await request(origin, sibling + '/integration', 200, { method: 'PUT', cookie, body: { apiKey: null } });
		provider.next('quota');
		assert.deepEqual((await request(origin, send, 502, { method: 'POST', cookie })).data, {
			message: 'The workspace memo could not be sent.',
		});
		provider.next('redirect');
		await request(origin, send, 502, { method: 'POST', cookie });
		provider.verify();
		assert.deepEqual(authorization, [fixture.initialKey, fixture.rotatedKey, fixture.rotatedKey, fixture.rotatedKey].map(key => 'Bearer ' + key));

		await admin.query('UPDATE ??.notes_workspaces SET integration_settings=? WHERE id=?', [schema, 'damaged-fixture-envelope', workspace.split('/').pop()]);
		await request(origin, send, 500, { method: 'POST', cookie });
		for (let attempt = 0; attempt < 2; attempt++) {
			assert.deepEqual((await request(origin, settings, 200, { method: 'PUT', cookie, body: { apiKey: null } })).data, { configured: false });
		}
		assert.equal(await storedSettings(schema, workspace), null);
		await request(origin, send, 409, { method: 'POST', cookie });
		assert.equal(provider.requests.length, 4, 'only authorized delivery actions reach the provider');
		assert.equal(provider.accepted.size, 2);
		provider.verify();

		assert.equal((await stop()).code, 0);
		stop = undefined;
		const logs = await readFile(logFile, 'utf8');
		assert.ok(logs.includes(directory), 'the request monitor logged ordinary workspace activity');
		assert.ok(!logs.includes(fixture.initialKey) && !logs.includes(fixture.rotatedKey),
			'private integration inputs are omitted from request logs');
		console.log(edition.name + ' Notes rotated and reused private workspace keys across restart using the simulated Resend provider.');
	} finally {
		try {
			if (stop) await stop();
		} finally {
			try {
				await provider.close();
			} finally {
				if (created) await admin.query('DROP DATABASE ??', [schema]);
			}
		}
	}
}

try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root);
	admin = await createConnection({ host: '127.0.0.1', port: dbPort, user: login, password, connectTimeout: 5000 });
	for (const edition of [{
		name: 'TypeScript', command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'], cwd: starter,
		ready: 'DB3 API ready.', migrate: { command: 'npm', args: ['run', 'db:migrate'] },
		apps: { command: 'npm', prefix: ['run', 'db3', '--'] },
	}, {
		name: 'Go', command: goBinary, args: ['-role=web'], cwd: go, ready: 'db3 Go Notes ready at',
		migrate: { args: ['-migrate'] }, apps: { prefix: [] },
	}, {
		name: 'Rust', command: rustBinary, args: ['--web'], cwd: rust, ready: 'db3 Rust demo ready at',
		migrate: { args: ['--migrate'] }, apps: { prefix: [] },
	}]) await verifyCompatibilityCase('auth.workspace-credentials.v1', edition.name, () => exercise(edition));
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
