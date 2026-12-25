import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import sharp from 'sharp';
import { availablePort, bounded, notesFixtureBinaries, notesWebRoles, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...rest] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && rest.length === 0, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: starter } = typescriptNotesProject();
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-page-capture-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-page-capture-'));
const token = randomBytes(32).toString('hex');
const databaseLogin = {
	host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
	password: decodeURIComponent(database.password), connectTimeout: 5_000,
};
const servers = [];
let admin;
let stopWorker;
let outsideHits = 0;
let leakedCredentials = 0;
let renderedHits = 0;
let holding;

/** Opens a synthetic source and records the exact listener for cleanup. */
async function sourceServer(handle) {
	const server = createServer(handle);
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return 'http://127.0.0.1:' + server.address().port;
}

/** Displays locally rendered content and provides a response that can be cancelled. */
function serveSource(request, response, outside) {
	const navigation = [fixture.target, fixture.cancelTarget, fixture.outsideRedirect].includes(request.url);
	if ((navigation && request.headers.cookie) || request.headers.authorization || request.headers['proxy-authorization']) leakedCredentials++;
	if (request.url === fixture.outsideRedirect) {
		response.writeHead(302, { location: outside + '/outside' }).end();
		return;
	}
	if (request.url === fixture.cancelTarget && holding) {
		holding.response = response;
		holding.started.resolve();
		response.once('close', holding.closed.resolve);
		return;
	}
	if (request.url === fixture.target) {
		renderedHits++;
		response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'capture_fixture=local; Path=/; HttpOnly' });
		response.end('<!doctype html><title>Rendered fixture</title><body><script>document.documentElement.style.backgroundColor="rgb(' +
			fixture.renderedBackground.join(',') + ')"</script></body>');
		return;
	}
	response.writeHead(404).end();
}

/** Registers a private synthetic Notes account through the normal authentication route. */
async function signIn(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: 'Capture fixture', email, password: 'notes-capture-fixture-password' },
	});
	assert.ok(cookie);
	return cookie;
}

/** Exercises the real Notes route, guarded worker and private attachment library on one launcher. */
async function exercise(edition, source, worker) {
	const schema = 'db3_notes_capture_' + randomBytes(8).toString('hex');
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const appDatabase = new URL(database);
	appDatabase.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: appDatabase.toString(), DB3_DEMO_DATABASE_URL: appDatabase.toString(),
		DB3_DATABASE_DSN: databaseLogin.user + ':' + databaseLogin.password + '@tcp(127.0.0.1:' + databaseLogin.port + ')/' + schema + '?parseTime=true',
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_ATTACHMENT_MAX_BYTES: String(1 << 20),
		GOOGLE_AUTH_CLIENT_ID: '', DB3_NOTES_GOOGLE_JWKS_URL: '', DB3_NOTES_IMPORT_ORIGIN: '',
		DB3_NOTES_CAPTURE_WORKER: worker, DB3_NOTES_CAPTURE_TOKEN: token, DB3_NOTES_CAPTURE_ORIGIN: source,
	};
	delete env.DB3_NOTES_FLOW_FILE;
	delete env.DB3_NOTES_STRIPE_WEBHOOK_SECRET;
	delete env.DB3_NOTES_STRIPE_API_KEY;
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		prepare(edition.name + ' migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env });
		const owner = await signIn(origin, 'capture-owner@example.test');
		const other = await signIn(origin, 'capture-stranger@example.test');
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: { title: 'Capture evidence', body: 'Private reference.' } });
		const note = data.note ?? data;
		const collection = '/api/notes/' + note.id + '/attachments';
		const route = collection + '/capture';
		const before = renderedHits;
		/** Requests a capture using only the caller's ordinary Notes session. */
		const capture = (cookie, path, status, requestOrigin = origin) => request(origin, route, status, {
			method: 'POST', cookie, body: { url: source + path }, requestOrigin,
		});
		await capture(undefined, fixture.target, 401);
		await capture(other, fixture.target, 404);
		await capture(owner, fixture.target, 403, 'https://other.example.test');
		assert.equal(renderedHits, before);
		const refused = await capture(owner, fixture.outsideRedirect, 400);
		assert.equal(refused.data.code, 'capture_destination');
		assert.deepEqual((await request(origin, collection, 200, { cookie: owner })).data.attachments, []);

		const { data: created } = await capture(owner, fixture.target, 201);
		assert.equal(created.attachment.name, fixture.name);
		assert.equal(created.attachment.mimeType, fixture.contentType);
		const member = collection + '/' + created.attachment.id;
		await request(origin, member, 404, { cookie: other });
		const download = await fetch(origin + member, { headers: { cookie: owner } });
		assert.equal(download.status, 200);
		assert.equal(download.headers.get('cache-control'), 'private, no-store');
		const png = Buffer.from(await download.arrayBuffer());
		const metadata = await sharp(png).metadata();
		assert.deepEqual([metadata.width, metadata.height], fixture.viewport);
		const pixel = await sharp(png).extract({ left: 0, top: 0, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
		assert.deepEqual([...pixel], fixture.renderedBackground);
		assert.equal(renderedHits, before + 1);

		const { data: disposable } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie: owner, body: { title: 'Capture deletion fixture', body: 'Remove during capture.' },
		});
		const removedPath = '/api/notes/' + (disposable.note ?? disposable).id;
		holding = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
		const removed = request(origin, removedPath + '/attachments/capture', 404, {
			method: 'POST', cookie: owner, body: { url: source + fixture.cancelTarget },
		});
		removed.catch(() => undefined);
		try {
			await bounded(holding.started.promise, 6_000, edition.name + ' opened the page for the removable note');
			await request(origin, removedPath, 200, { method: 'DELETE', cookie: owner });
			holding.response.writeHead(200, { 'content-type': 'text/html' }).end('<main>The note was removed.</main>');
			await removed;
		} finally {
			holding.response?.destroy();
			holding = undefined;
		}

		holding = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
		const cancel = new AbortController();
		const disconnected = fetch(origin + route, {
			method: 'POST', headers: { origin, cookie: owner, 'content-type': 'application/json' },
			body: JSON.stringify({ url: source + fixture.cancelTarget }), signal: cancel.signal,
		});
		disconnected.catch(() => undefined);
		try {
			await bounded(holding.started.promise, 6_000, edition.name + ' opened the held page');
			cancel.abort();
			await assert.rejects(disconnected, { name: 'AbortError' });
			await bounded(holding.closed.promise, 4_000, edition.name + ' closed the held capture');
		} finally {
			cancel.abort();
			holding = undefined;
		}
		const inventory = (await request(origin, collection, 200, { cookie: owner })).data.attachments;
		assert.deepEqual(inventory.map(file => file.id), [created.attachment.id]);
		console.log(edition.name + ' Notes saved a rendered PNG and passed capture ownership, origin refusal, note deletion and cancellation.');
	} finally {
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const outside = await sourceServer((_request, reply) => { outsideHits++; reply.writeHead(200).end('outside fixture'); });
	const source = await sourceServer((request, reply) => serveSource(request, reply, outside));
	const binaries = notesFixtureBinaries(go, rust, root);
	const port = String(await availablePort());
	const worker = 'http://127.0.0.1:' + port;
	stopWorker = await start({
		name: 'Codex Notes capture worker', command: process.execPath,
		args: ['--import', 'tsx', 'scripts/capture-worker.ts'], cwd: starter,
		ready: 'Notes capture worker ready at ' + worker,
		env: { ...process.env, DB3_NOTES_CAPTURE_TOKEN: token, DB3_NOTES_CAPTURE_WORKER_PORT: port },
	});
	const unauthenticated = await fetch(worker + '/capture', { method: 'POST' });
	assert.equal(unauthenticated.status, 401);
	admin = await createConnection(databaseLogin);
	for (const edition of notesWebRoles(go, rust, binaries)) {
		await verifyCompatibilityCase('requests.page-capture.v1', edition.name, () => exercise(edition, source, worker));
	}
	assert.equal(outsideHits, 0);
	assert.equal(leakedCredentials, 0);
} finally {
	try {
		if (stopWorker) assert.equal((await stopWorker()).code, 0, 'owned capture worker did not close cleanly');
	} finally {
		try { await admin?.end(); }
		finally {
			try {
				await Promise.all(servers.map(server => new Promise(done => { server.close(done); server.closeAllConnections(); })));
			} finally { await rm(root, { recursive: true, force: true }); }
		}
	}
}
