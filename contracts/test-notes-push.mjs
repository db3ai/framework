import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { startLoopbackPush } from './loopback-web-push.mjs';
import { fixture, verifyPushDelivery } from './web-push-fixture.mjs';
import { availablePort, prepare, preparedNativeNotes, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { enrollNotesBrowser, queueBrowserReview, removeNotesBrowser } from './notes-push-browser.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || options.join() === '--browser'),
	'Usage: node contracts/test-notes-push.mjs GO_CHECKOUT RUST_CHECKOUT [--browser]');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use disposable MariaDB on IPv4 loopback.');
const account = { host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 };
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-push-'));
const typescript = typescriptNotesProject();
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const devicesPath = '/api/push/devices';
const runFile = promisify(execFile);
let browser;
let admin;
let provider;
let expected;
const received = [];

/** Confirms the separate worker sent the fixed note notice over its real encrypted provider transport. */
function accept(path, headers, body) {
	assert.equal(path, expected.path);
	verifyPushDelivery(headers, body, { ttl: 86400, urgency: 'normal', message: {
		title: 'Review your note', body: 'Open Notes to review the saved note.', href: '/', tag: expected.tag,
	} });
	received.push(path);
	return { status: 201 };
}

/** Runs the ordinary web process and starts the Vite proxy for the TypeScript browser case. */
async function startWeb(edition, env, origin, useVite) {
	const stopApi = await start({ ...edition, env });
	try {
		let stopVite;
		if (useVite) {
			const require = createRequire(resolve(edition.cwd, 'package.json'));
			const vite = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
			stopVite = await start({
				name: 'Notes development frontend', cwd: edition.cwd, command: process.execPath, env, processGroup: true,
				args: [vite, '--host', '127.0.0.1', '--port', new URL(origin).port, '--strictPort', '--configLoader', 'runner'],
				ready: origin,
			});
		}
		/** Drains both owned web processes before another role or fixture takes the database. */
		return async () => {
			try { await stopVite?.(); } finally { assert.equal((await stopApi()).code, 0); }
		};
	} catch (error) {
		await stopApi();
		throw error;
	}
}

/** Registers a real fixture owner with a private session. */
async function register(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name, email: name.toLowerCase() + '@example.test', password: 'Synthetic Notes password 123!',
	} });
	assert.ok(cookie);
	return cookie;
}

/** Creates a saved note using the normal owner-scoped route. */
async function note(origin, cookie, title) {
	return (await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: {
		title, body: 'Only the owner can read this fixture note.',
	} })).data.note.id;
}

/** Files an in-app item with a Web Push follow-up for this owner's note. */
async function submit(origin, cookie, id, status = 202) {
	return (await request(origin, '/api/notifications/demo', status, { method: 'POST', cookie, body: { noteId: id } })).data;
}

/** Uses one edition's public enrollment, inbox and delivery routes on disposable state. */
async function exercise(edition, page) {
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const schema = 'db3_notes_push_' + randomBytes(8).toString('hex');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const useVite = Boolean(page && edition.name === 'TypeScript');
	const port = useVite ? String(await availablePort()) : new URL(origin).port;
	const url = new URL(database);
	url.pathname = '/' + schema;
	const env = {
		...process.env, ...provider.env,
		NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: url.toString(), DB3_DEMO_DATABASE_URL: url.toString(),
		DB3_DATABASE_DSN: `${account.user}:${account.password}@tcp(${account.host}:${account.port})/${schema}?parseTime=true`,
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		APP_KEY: fixture.applicationKey, DB3_NOTES_WEB_PUSH: '1', DB3_NOTES_PUSH_HOSTS: fixture.providerHost,
		DB3_NOTES_PUSH_SUBJECT: fixture.subject, DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
		GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '', DB3_NOTES_GOOGLE_JWKS_URL: '',
		APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_RECOVERY_PROVIDER: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const providerPath = '/' + edition.name.toLowerCase();
	const subscription = { endpoint: `https://${fixture.providerHost}${providerPath}`, expirationTime: null,
		keys: { p256dh: fixture.receiverPublic, auth: fixture.auth } };
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		const migration = edition.name === 'TypeScript' ? { command: 'npm', args: ['run', 'db:migrate'] } :
			{ command: edition.command, args: [edition.name === 'Go' ? '-migrate' : '--migrate'] };
		prepare(edition.name + ' push migration', migration.command, migration.args, edition.cwd, env);
		stop = await startWeb(edition, env, origin, useVite);
		assert.equal((await request(origin, '/api/config', 200)).data.webPushEnabled, true);
		await request(origin, devicesPath, 401);
		const owner = await register(origin, 'Owner');
		const reader = await register(origin, 'Reader');
		const unread = await note(origin, owner, 'Leave unread');
		const read = await note(origin, owner, 'Read before the worker');
		const receiptCount = received.length;
		const device = page ? await enrollNotesBrowser(page, origin, owner, subscription) :
			(await request(origin, devicesPath, 201, { method: 'POST', cookie: owner, body: { subscription, label: 'This browser' } })).data.device;
		assert.equal(device.label, 'This browser');
		assert.equal(device.lastUsedAt, null);
		assert.deepEqual(Object.keys(device).sort(), ['createdAt', 'id', 'label', 'lastUsedAt']);
		assert.deepEqual((await request(origin, devicesPath, 200, { cookie: reader })).data, { publicKey: fixture.publicKey, devices: [] });
		assert.equal((await request(origin, devicesPath, 200, { cookie: owner })).data.publicKey, fixture.publicKey);
		assert.deepEqual((await request(origin, devicesPath, 200, {
			method: 'DELETE', cookie: reader, body: { endpoint: subscription.endpoint },
		})).data, { removed: false });
		await request(origin, devicesPath, 403, { method: 'POST', cookie: owner, body: { subscription }, requestOrigin: 'https://outside.example.test' });
		await request(origin, devicesPath, 400, { method: 'POST', cookie: owner, body: { subscription: {
			...subscription, keys: { ...subscription.keys, p256dh: 'invalid' },
		} } });
		await submit(origin, reader, unread, 403);
		const queued = page ? await queueBrowserReview(page, unread) : await submit(origin, owner, unread);
		const repeated = await submit(origin, owner, unread);
		assert.equal(repeated.inApp.id, queued.inApp.id);
		assert.deepEqual(queued.channels, { push: 'held' });
		const consumed = await submit(origin, owner, read);
		assert.deepEqual(consumed.channels, { push: 'held' });
		await request(origin, '/api/inbox/read?noteId=' + read, 200, {
			method: 'POST', cookie: owner, body: { subject: 'note:' + read },
		});
		assert.equal(received.length, receiptCount);
		expected = { path: providerPath, tag: 'note:' + unread };
		await page?.goto('about:blank');
		await stop();
		stop = undefined;

		// Run real worker entry points while the synthetic HTTPS provider keeps serving.
		for (let attempt = 0; attempt < 3; attempt++) {
			await runFile(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
		}
		assert.deepEqual(received.slice(receiptCount), [expected.path]);
		stop = await startWeb(edition, env, origin, useVite);
		const { data } = await request(origin, '/api/notifications', 200, { cookie: owner });
		assert.deepEqual(Object.fromEntries(data.records.filter(record => record.channel === 'push').map(record => [record.inAppId, record.status])),
			{ [queued.inApp.id]: 'sent', [consumed.inApp.id]: 'skipped' });
		const persisted = (await request(origin, devicesPath, 200, { cookie: owner })).data;
		assert.equal(persisted.publicKey, fixture.publicKey);
		assert.equal(persisted.devices.length, 1);
		assert.equal(persisted.devices[0].id, device.id);
		assert.ok(persisted.devices[0].lastUsedAt && Number.isFinite(Date.parse(persisted.devices[0].lastUsedAt)));
		if (page) await removeNotesBrowser(page, origin);
		else await request(origin, devicesPath, 200, { method: 'DELETE', cookie: owner, body: { endpoint: subscription.endpoint } });
		assert.deepEqual((await request(origin, devicesPath, 200, { cookie: owner })).data.devices, []);
		assert.deepEqual((await request(origin, '/api/notifications', 200, { cookie: reader })).data.records, []);
		console.log(edition.name + ' Notes enrolled a device, delivered one unread review from a separate worker and retained the receipt through web replacement.');
	} finally {
		try { await page?.goto('about:blank').catch(() => {}); } finally {
			try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
		}
	}
}

try {
	const prepared = preparedNativeNotes();
	const goBinary = prepared?.go ?? resolve(root, 'db3-notes-push');
	const rustBinary = prepared?.rust ?? resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug', 'db3-demo');
	if (!prepared) {
		prepare('Go Notes build', 'go', ['build', '-mod=readonly', '-o', goBinary, './cmd/db3-notes'], go);
		const features = options.length ? 'web-push,vue-ssr' : 'web-push';
		prepare('Rust Notes Push build', 'cargo', ['build', '--locked', '-p', 'db3-demo',
			'--no-default-features', '--features', features], rust);
	}
	const editions = [
		{ name: 'TypeScript', ...typescript, args: ['--import', 'tsx', 'server/index.ts'],
			ready: 'DB3 API ready.', worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'default'] },
		{ name: 'Go', command: goBinary, args: ['-role=web'], cwd: go, ready: 'db3 Go Notes ready at', worker: ['-notification-once'] },
		{ name: 'Rust', command: rustBinary, args: ['--web'], cwd: rust, ready: 'db3 Rust demo ready at', worker: ['--notification-once'] },
	];
	let page;
	if (options.length) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-push-browser'), {
			headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(12_000);
	}
	provider = await startLoopbackPush(accept);
	admin = await createConnection(account);
	for (const edition of editions) await verifyCompatibilityCase('realtime.web-push.v1', edition.name, () => exercise(edition, page));
	if (options.length) console.log('The dedicated Chromium profile completed enrollment and removal in all three Notes editions.');
} finally {
	try { await browser?.close(); } finally {
		try { await admin?.end(); } finally {
			try { await provider?.close(); } finally { await rm(root, { recursive: true, force: true }); }
		}
	}
	if (provider?.failures.length) throw new AggregateError(provider.failures, 'The loopback provider refused a Notes delivery');
}
