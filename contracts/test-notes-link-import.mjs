import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { Agent, createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { finished } from 'node:stream/promises';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { attachmentBytes, verifyNotesBodyLimits } from './verify-notes-body-limits.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-link-import-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-link-import-'));
const servers = [];
const hits = [];
const stalled = new Map();
const password = 'notes-link-fixture-password';
const databaseLogin = {
	host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
	password: decodeURIComponent(database.password), connectTimeout: 5000,
};
let admin;
let unexpectedRequests = 0;
let fixtureError;

/** Opens a disposable external-source listener on a distinct loopback origin. */
async function sourceServer(handler) {
	const server = createServer(handler);
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return 'http://127.0.0.1:' + server.address().port;
}

/** Sends controlled status, byte and streaming cases through the launcher's real outbound transport. */
function serveSource(request, reply, outside) {
	try {
		assert.equal(request.method, 'GET');
		assert.equal(request.headers.accept, 'text/plain');
		assert.equal(request.headers.authorization, undefined);
		assert.equal(request.headers.cookie, undefined);
		hits.push(request.url);
		const plain = { 'Content-Type': 'text/plain; charset=UTF-8' };
		switch (request.url) {
			case '/first': return reply.writeHead(302, { Location: '/text' }).end();
			case '/outside': return reply.writeHead(302, { Location: outside + '/source' }).end();
			case '/loop': return reply.writeHead(302, { Location: '/loop' }).end();
			case '/text': return reply.writeHead(200, plain).end(fixture.text);
			case '/html': return reply.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Read in a browser.</p>');
			case '/bad-text': return reply.writeHead(200, plain).end(Buffer.from([0xff, 0xfe]));
			case '/too-large': return reply.writeHead(200, plain).end('x'.repeat(fixture.maximumBytes + 1));
			case '/compressed': return reply.writeHead(200, { ...plain, 'Content-Encoding': 'gzip' }).end(gzipSync(fixture.text));
			case '/compressed-large': return reply.writeHead(200, { ...plain, 'Content-Encoding': 'gzip' }).end(gzipSync('x'.repeat(fixture.maximumBytes + 1)));
			case '/unavailable': return reply.writeHead(404, plain).end('Missing example document.');
			case '/timeout':
			case fixture.drain.path:
			case '/cancel': {
				const pending = stalled.get(request.url);
				assert.ok(pending && !pending.reply);
				pending.reply = reply;
				reply.once('close', pending.closed.resolve);
				reply.writeHead(200, plain);
				reply.write(request.url === fixture.drain.path ? fixture.drain.prefix : 'Incomplete ');
				pending.started.resolve();
				return;
			}
			default: assert.fail('Unknown source path.');
		}
	} catch (error) {
		fixtureError = error;
		if (reply.headersSent) reply.destroy();
		else reply.writeHead(500).end();
	}
}

/** Registers an ordinary synthetic owner and uses the launcher's own session. */
async function register(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: 'Notes import fixture', email, password },
	});
	assert.ok(cookie);
	return cookie;
}

/** Creates observers for one held response at a time. */
function observeStall(path) {
	const pending = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
	stalled.set(path, pending);
	return pending;
}

/** Opens an idle keep-alive connection whose closure identifies entry into HTTP drain. */
async function observeIdleConnection(origin) {
	const agent = new Agent({ keepAlive: true, maxSockets: 1 });
	const closed = Promise.withResolvers();
	try {
		const probe = get(origin + '/health', { agent });
		probe.once('socket', socket => socket.once('close', closed.resolve));
		const [reply] = await bounded(once(probe, 'response'), 2_000, 'Keep-alive readiness request');
		assert.equal(reply.statusCode, 200);
		assert.notEqual(reply.headers.connection, 'close');
		const consumed = finished(reply, { cleanup: true });
		reply.resume();
		await bounded(consumed, 2_000, 'Read the idle connection response');
		return { agent, closed: closed.promise };
	} catch (error) {
		agent.destroy();
		throw error;
	}
}

/** Verifies that a fresh connection cannot start a handler after draining begins. */
async function verifyAdmissionClosed(origin) {
	const probe = get(origin + '/health', { agent: false });
	try {
		const [reply] = await bounded(once(probe, 'response'), 2_000, 'Shutdown admission probe');
		reply.resume();
		assert.equal(reply.statusCode, 503);
	} catch (error) {
		if (!['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code)) throw error;
	} finally {
		probe.destroy();
	}
}

/** Lets the real launcher drain an admitted import, then returns the committed note. */
async function drainImport(source, origin, read, stop) {
	const idle = await observeIdleConnection(origin);
	const held = observeStall(fixture.drain.path);
	const active = read(source + fixture.drain.path, 201, {
		body: { url: source + fixture.drain.path, title: fixture.drain.title },
	});
	active.catch(() => {});
	let shuttingDown;
	try {
		await bounded(held.started.promise, 3_000, 'The admitted import read its first source bytes');
		shuttingDown = stop();
		shuttingDown.catch(() => {});
		await bounded(idle.closed, 2_000, 'Graceful shutdown closed the idle HTTP connection');
		await verifyAdmissionClosed(origin);
		if (held.reply.destroyed) {
			const exit = await shuttingDown;
			await assert.doesNotReject(active, `HTTP shutdown closed the admitted import before its source finished (exit ${exit.code ?? exit.signal})`);
			assert.fail('The source closed before the importer could read the remaining bytes.');
		}
		held.reply.end(fixture.drain.suffix);
		const { data } = await active;
		assert.equal(data.note.title, fixture.drain.title);
		assert.equal(data.note.body, fixture.drain.prefix + fixture.drain.suffix);
		assert.equal((await shuttingDown).code, 0);
		return data.note;
	} finally {
		idle.agent.destroy();
		held.reply?.destroy();
		await shuttingDown?.catch(() => {});
	}
}

/** Tests the Notes import against one normal launcher and a fresh schema. */
async function exercise(edition, source) {
	const schema = 'db3_notes_import_' + randomBytes(8).toString('hex');
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const appDatabase = new URL(database);
	appDatabase.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB_CONNECTION: 'mariadb',
		DATABASE_URL: appDatabase.toString(), DB3_DEMO_DATABASE_URL: appDatabase.toString(),
		DB3_DATABASE_DSN: `${databaseLogin.user}:${databaseLogin.password}@tcp(127.0.0.1:${databaseLogin.port})/${schema}?parseTime=true`,
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		GOOGLE_AUTH_CLIENT_ID: '', DB3_NOTES_GOOGLE_JWKS_URL: '', DB3_NOTES_IMPORT_ORIGIN: '',
		DB3_NOTES_ATTACHMENT_MAX_BYTES: String(attachmentBytes), DB3_NOTES_HTTP_ERROR_BOUNDARY: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	let output = '';
	/** Retains the launcher's last diagnostics for a failed fixture. */
	function capture(chunk) {
		output = (output + chunk).slice(-4000);
	}
	try {
		prepare(edition.name + ' migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env, onOutput: capture });
		const owner = await register(origin, 'link-owner@example.test');
		const other = await register(origin, 'link-stranger@example.test');
		const path = '/api/notes/import';
		/** Uses the authenticated normal HTTP route with the same title in each case. */
		async function read(url, expected, options = {}) {
			return request(origin, path, expected, {
				method: 'POST', cookie: owner, body: { url, title: fixture.title }, ...options,
			});
		}
		const before = hits.length;
		assert.equal((await read(source + '/text', 400)).data.code, 'link_destination');
		assert.equal(hits.length, before, 'The default policy must refuse the local source before an HTTP request.');
		assert.equal((await stop()).code, 0);
		stop = undefined;
		const configured = { ...edition, env: { ...env, DB3_NOTES_IMPORT_ORIGIN: source }, onOutput: capture };
		stop = await start(configured);
		await read(source + '/text', 401, { cookie: undefined });
		await read(source + '/text', 403, { requestOrigin: 'http://another-origin.test' });
		const invalid = await read(source + '/text', 400, { body: { url: source + '/text', title: fixture.title, allowPrivate: true } });
		assert.equal(invalid.data.code, 'invalid_link');
		assert.equal(hits.length, before);

		for (const route of ['/first', '/compressed']) {
			const { data } = await read(source + route, 201);
			assert.equal(data.sourceUrl, source + (route === '/first' ? '/text' : route));
			assert.equal(data.note.title, fixture.title);
			assert.equal(data.note.body, fixture.text);
			assert.ok(data.note.createdAt && data.note.updatedAt, `${edition.name} import initializes both timestamps`);
			const saved = '/api/notes/' + data.note.id;
			assert.deepEqual((await request(origin, saved, 200, { cookie: owner })).data.note, data.note,
				`${edition.name} import response matches the saved note`);
			await request(origin, saved, 404, { cookie: other });
		}
		for (const scenario of fixture.failures) {
			const pending = scenario.path === '/timeout' ? observeStall(scenario.path) : undefined;
			const { data } = await read(source + scenario.path, scenario.status);
			assert.equal(data.code, scenario.code, scenario.path);
			if (pending) await bounded(pending.closed.promise, 3_000, 'Deadline released the source connection');
		}
		const hanging = observeStall('/cancel');
		const cancel = new AbortController();
		// Connect normally, read a source prefix, then drop the importer HTTP request.
		const abandoned = fetch(origin + path, {
			method: 'POST', headers: { Origin: origin, Cookie: owner, 'Content-Type': 'application/json' },
			body: JSON.stringify({ url: source + '/cancel', title: fixture.title }), signal: cancel.signal,
		});
		abandoned.catch(() => {});
		try {
			await bounded(hanging.started.promise, 3_000, 'Import began reading the source');
			cancel.abort();
			await assert.rejects(abandoned, { name: 'AbortError' });
			await bounded(hanging.closed.promise, 3_000, 'Client disconnect released the source connection');
		} finally { cancel.abort(); }
		assert.equal((await request(origin, '/api/notes', 200, { cookie: owner })).data.notes.length, 2);
		assert.equal((await request(origin, '/api/notes', 200, { cookie: other })).data.notes.length, 0);
		assert.equal(hits.slice(before).filter(hit => hit === '/loop').length, 5, 'The default follows four redirects.');
		assert.equal(unexpectedRequests, 0, 'A cross-origin redirect must never reach its destination.');
		const committed = await drainImport(source, origin, read, stop);
		stop = undefined;
		stop = await start(configured);
		const saved = '/api/notes/' + committed.id;
		const { data: { note: restored } } = await request(origin, saved, 200, { cookie: owner });
		for (const field of ['id', 'owner', 'title', 'body']) {
			assert.equal(restored[field], committed[field], field + ' persisted through shutdown');
		}
		await request(origin, saved, 404, { cookie: other });
		assert.equal(fixtureError, undefined);
		await verifyNotesBodyLimits(origin, source, owner, other);
		console.log(`${edition.name} cancelled interrupted reads and drained an admitted import through restart`);
		console.log(`${edition.name} passed buffered and streamed request byte limits`);
	} catch (error) {
		throw new Error(`${edition.name}: ${error.message}\n${output.trim()}`, { cause: error });
	} finally {
		for (const pending of stalled.values()) pending.reply?.destroy();
		stalled.clear();
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const outside = await sourceServer((_req, reply) => { unexpectedRequests += 1; reply.writeHead(200).end('unexpected'); });
	const source = await sourceServer((req, reply) => serveSource(req, reply, outside));
	const binaries = notesFixtureBinaries(go, rust, root);
	const rustBinary = resolve(root, 'db3-rust-notes');
	await copyFile(binaries.rust, rustBinary, constants.COPYFILE_FICLONE);
	admin = await createConnection(databaseLogin);
	for (const edition of notesWebRoles(go, rust, { ...binaries, rust: rustBinary })) {
		await verifyCompatibilityCase('requests.link-import.v1', edition.name, () => exercise(edition, source));
	}
} finally {
	try { await admin?.end(); } finally {
		try {
			await Promise.all(servers.map(server => new Promise(done => { server.close(done); server.closeAllConnections(); })));
		} finally { await rm(root, { recursive: true, force: true }); }
	}
}
