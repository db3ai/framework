import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http, request as proxyRequest } from 'node:http';
import { createServer as https } from 'node:https';
import { connect as proxyUpgrade } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import {
	availablePort, bounded, notesFixtureBinaries, notesWebRoles, prepare, request, start,
	typescriptNotesProject, verifyCompatibilityCase,
} from './notes-process-fixture.mjs';
import { createNotesSocket, createNotesViewer, viewUntil } from './notes-conversation-viewer.mjs';
import { openNotesAssistant, sendNotesQuestion, verifyNotesAssistantNavigation, waitForBrowserSnapshot, waitForNotesAnswer } from './notes-assistant-browser.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || options.length === 1 && options[0] === '--browser'),
	'Supply the Go and Rust checkouts and optionally --browser.');
const withBrowser = options.includes('--browser');
const caseId = withBrowser ? 'ai.browser-assistant.v1' : 'ai.conversation-recovery.v1';
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const ownerEmail = 'owner@example.test';
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-context-limit-v1.json', import.meta.url), 'utf8'));
const runFile = promisify(execFile);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-context-limit-'));
const providers = [];
const proxiedSockets = new Set();
const states = new Map();
const password = 'fixture-password-123';
const auth = { host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
	password: decodeURIComponent(database.password), connectTimeout: 5_000 };
let admin;
let browser;

/** Sends one bounded stream of synthetic events to the normal Responses adapter. */
function modelReply(reply, index, output, error) {
	const terminal = {
		id: `context_limit_${index}`, object: 'response', created_at: 1, model: fixture.model,
		status: error ? 'failed' : 'completed', output, error: error ?? null,
		usage: error ? fixture.rejectedUsage : fixture.usage,
	};
	const events = [
		{ type: 'response.created', response: { ...terminal, status: 'in_progress', output: [], error: null, usage: null } },
		...(error ? [] : output.flatMap((item, output_index) => [
			{ type: 'response.output_item.added', output_index, item },
			{ type: 'response.output_item.done', output_index, item },
		])),
		{ type: error ? 'response.failed' : 'response.completed', response: terminal },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	reply.end(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Leaves a real provider response open across each step of the viewer's disconnect and recovery. */
async function streamRecovery(reply, state) {
	const item = { type: 'message', id: 'reply_after_reconnect', role: 'assistant', status: 'in_progress', content: [] };
	const initial = { id: 'context_limit_recovery', object: 'response', created_at: 1, model: fixture.model,
		status: 'in_progress', output: [], error: null, usage: null };
	let sequence = 0;
	/** Sends the next raw provider frame through the edition's ordinary stream adapter. */
	function send(type, fields) {
		reply.write(`data: ${JSON.stringify({ type, ...fields, sequence_number: sequence++ })}\n\n`);
	}
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	send('response.created', { response: initial });
	send('response.output_item.added', { output_index: 0, item });
	state.recoveryStarted.resolve();
	for (const [index, segment] of fixture.recover.segments.entries()) {
		await state.recoveryGates[index].promise;
		if (reply.destroyed) return;
		send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: segment });
	}
	await state.recoveryGates[fixture.recover.segments.length].promise;
	if (reply.destroyed) return;
	const completed = { ...item, status: 'completed', content: [{ type: 'output_text', text: fixture.recover.reply, annotations: [] }] };
	send('response.output_item.done', { output_index: 0, item: completed });
	send('response.completed', { response: { ...initial, status: 'completed', output: [completed], usage: fixture.usage } });
	reply.end();
}

/** Makes the model read the saved note, refuse the next call, and accept an intentional continuation. */
async function respond(req, reply) {
	const [, edition, version, operation] = req.url.split('/');
	const state = states.get(edition);
	try {
		assert.ok(state && version === 'v1' && operation === 'responses' && req.method === 'POST');
		assert.equal(req.headers.authorization, 'Bearer notes-context-limit-fixture');
		let wire = '';
		for await (const chunk of req) {
			wire += chunk.toString();
			assert.ok(wire.length < 64_000);
		}
		const body = JSON.parse(wire);
		assert.equal(body.model, fixture.model);
		assert.ok(body.stream && body.context_management?.[0]?.compact_threshold === fixture.threshold);
		const user = JSON.stringify(body.input.filter(item => item.role === 'user').at(-1));
		const toolResult = body.input.find(item => item.type === 'function_call_output' && item.call_id === fixture.tool.call_id);
		if (user.includes(fixture.stop.message)) {
			const silent = state.silent;
			assert.ok(silent && !silent.reply, 'A stopped turn must not repeat the provider call.');
			state.calls.push('silent');
			silent.reply = reply;
			reply.once('close', silent.closed.resolve);
			reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
			reply.write(`data: ${JSON.stringify({ type: 'response.created', sequence_number: 0, response: {
				id: 'context_limit_silent', object: 'response', created_at: 1, model: fixture.model,
				status: 'in_progress', output: [], error: null, usage: null,
			} })}\n\n`);
			silent.started.resolve();
			return;
		}
		if (user.includes(fixture.stop.fresh)) {
			state.calls.push('fresh');
			reply.once('finish', state.silent.continued.resolve);
			return modelReply(reply, state.calls.length, [{ type: 'message', id: 'reply_after_stop', role: 'assistant',
				status: 'completed', content: [{ type: 'output_text', text: fixture.stop.reply, annotations: [] }] }]);
		}
		if (user.includes(fixture.direct)) {
			state.calls.push('legacy');
			reply.writeHead(400, { 'Content-Type': 'application/json' });
			return reply.end(JSON.stringify({ error: fixture.legacyProviderError }));
		}
		if (user.includes(fixture.overflow)) {
			if (!toolResult) {
				state.calls.push('tool');
				assert.ok(body.tools.some(tool => tool.name === fixture.tool.name));
				return modelReply(reply, state.calls.length, [fixture.tool]);
			}
			state.calls.push('overflow');
			assert.ok(JSON.stringify(toolResult).includes(fixture.note.body), 'The real Notes tool must have completed.');
			state.overflowReached.resolve();
			await state.overflowGate.promise;
			const unusableOutput = { ...fixture.tool, id: 'fc_refused_output', call_id: 'unusable_refused_output' };
			return modelReply(reply, state.calls.length, [unusableOutput], fixture.providerError);
		}
		const repeated = user.includes(fixture.recover.message);
		assert.ok(repeated || user.includes(fixture.initial.message));
		if (repeated) {
			assert.ok(wire.includes(fixture.initial.reply) && wire.includes(fixture.overflow), 'Recovery can read the original saved exchange.');
			assert.ok(!wire.includes('unusable_refused_output'), 'Recovery must discard output from a rejected response.');
		}
		state.calls.push(repeated ? 'recover' : 'initial');
		if (repeated) return await streamRecovery(reply, state);
		const text = fixture.initial.reply;
		return modelReply(reply, state.calls.length, [{ type: 'message', id: `message_${state.calls.length}`, role: 'assistant',
			status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }]);
	} catch (error) {
		if (state) state.failure = error;
		reply.writeHead(400, { 'Content-Type': 'application/json' });
		reply.end(JSON.stringify({ error: { message: 'The loopback fixture rejected the request.' } }));
	}
}

/** Owns an unprivileged provider listener until the fixture finishes. */
async function serve(server) {
	providers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Gives the real TypeScript production host its sandboxed browser-facing HTTPS origin. */
async function notesReleaseOrigin(port, tls) {
	const edge = https(tls, (request, reply) => {
		const backend = proxyRequest({ hostname: '127.0.0.1', port, path: request.url, method: request.method,
			headers: { ...request.headers, 'x-forwarded-proto': 'https' } }, response => {
			reply.writeHead(response.statusCode, response.headers);
			response.pipe(reply);
		});
		backend.on('error', () => { if (!reply.headersSent) reply.writeHead(503); reply.end(); });
		reply.on('close', () => backend.destroy());
		request.pipe(backend);
	});
	edge.on('upgrade', (request, viewer, head) => proxyNotesSocket(port, request, viewer, head));
	return 'https://127.0.0.1:' + await serve(edge);
}

/** Forwards an upgrade to the real web host and closes both owned sockets together. */
function proxyNotesSocket(port, request, viewer, head) {
	const backend = proxyUpgrade({ host: '127.0.0.1', port });
	proxiedSockets.add(viewer);
	proxiedSockets.add(backend);
	backend.on('connect', () => {
		const headers = [];
		for (let index = 0; index < request.rawHeaders.length; index += 2) {
			headers.push(request.rawHeaders[index] + ': ' + request.rawHeaders[index + 1]);
		}
		backend.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n${headers.join('\r\n')}\r\n\r\n`);
		if (head.length) backend.write(head);
		viewer.pipe(backend).pipe(viewer);
	});
	backend.on('error', () => viewer.destroy());
	viewer.on('error', () => backend.destroy());
	viewer.on('close', () => { proxiedSockets.delete(viewer); backend.destroy(); });
	backend.on('close', () => { proxiedSockets.delete(backend); viewer.destroy(); });
}

/** Forwards the worker's authentic relay request and records the missed frame while the web host is down. */
async function traceRelay(origin, token, state) {
	const relay = http(async (req, reply) => {
		if (req.url === '/queue' && ['GET', 'POST'].includes(req.method) && req.headers.authorization === 'Bearer ' + token) {
			const upstream = proxyRequest(origin + '/_internal/realtime/queue', { method: req.method, headers: req.headers }, response => {
				reply.writeHead(response.statusCode, response.headers);
				response.on('error', () => reply.destroy());
				response.pipe(reply);
			});
			upstream.on('error', () => reply.headersSent ? reply.destroy() : reply.writeHead(503).end());
			reply.once('close', () => upstream.destroy());
			req.pipe(upstream);
			return;
		}
		if (req.url !== '/fixture-publish' || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
			reply.writeHead(403).end();
			return;
		}
		let body = '';
		for await (const chunk of req) {
			body += chunk.toString();
			if (body.length > 65_536) { reply.writeHead(413).end(); return; }
		}
		let frame;
		try { frame = JSON.parse(body); } catch { reply.writeHead(400).end(); return; }
		let status;
		try {
			const forwarded = await fetch(origin + '/_internal/realtime/publish', { method: 'POST', body,
				headers: { Authorization: req.headers.authorization, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(1_500) });
			await forwarded.text();
			status = forwarded.status;
		} catch {
			status = 503;
		}
		if (frame.data?.event?.delta === fixture.recover.segments[1]) state.missed.resolve(status);
		reply.writeHead(status).end();
	});
	relay.on('upgrade', (req, socket, head) => {
		if (req.url !== '/_internal/realtime/control' || state.controlSuspended) {
			socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
			return;
		}
		state.controlSockets.add(socket);
		socket.once('close', () => state.controlSockets.delete(socket));
		proxyNotesSocket(Number(new URL(origin).port), req, socket, head);
	});
	return await serve(relay);
}

/** Registers a real Notes identity and obtains its existing session cookie. */
async function register(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: { name: 'Notes fixture', email, password } });
	assert.ok(cookie);
	return cookie;
}

/** Observes a terminal receipt through the Notes API while a native fixture worker runs. */
async function terminal(origin, path, cookie) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const { data } = await request(origin, path, 200, { cookie });
		if (['completed', 'failed', 'cancelled'].includes(data.status)) return data;
		await delay(120);
	}
	assert.fail('Notes did not record a terminal conversation outcome.');
}

/** Reads the note's selected snapshot projection through its public HTTP route. */
async function snapshot(origin, path, cookie, query = 'view=conversation') {
	const { data } = await request(origin, `${path}/snapshot?${query}`, 200, { cookie });
	return data;
}

/** Verifies that a Notes session does not grant access to the Go worker control socket. */
async function verifyControlAccess(origin, cookie) {
	const path = '/_internal/realtime/control';
	const browserRequest = await fetch(origin + path, { headers: { Origin: origin, Cookie: cookie }, signal: AbortSignal.timeout(2_000) });
	await browserRequest.text();
	assert.equal(browserRequest.status, 403);
	const socket = new WebSocket(origin.replace(/^http/, 'ws') + path);
	const closed = Promise.withResolvers();
	let delivered = false;
	socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'authenticate', token: cookie.slice(cookie.indexOf('=') + 1) })), { once: true });
	socket.addEventListener('message', () => { delivered = true; });
	socket.addEventListener('close', event => closed.resolve(event.code), { once: true });
	try {
		assert.equal(await bounded(closed.promise, 8_000, 'Worker socket refused the user session'), 4401);
		assert.equal(delivered, false);
	} finally {
		if (socket.readyState < WebSocket.CLOSING) socket.close();
	}
}

/** Stops a live provider from another process and verifies the durable follow-up and connection. */
async function verifyProviderStop({ origin, producer = origin, path, owner, other, state, startWorker, disconnect }) {
	const silent = { started: Promise.withResolvers(), closed: Promise.withResolvers(), continued: Promise.withResolvers() };
	state.silent = silent;
	const callsBefore = state.calls.length;
	const first = (await request(producer, path + '/queue', 202, {
		method: 'POST', cookie: owner, body: { message: fixture.stop.message },
	})).data;
	const saved = path + '/' + first.conversationId;
	const running = saved + '/runs/' + first.requestId;
	let stopWorker;
	try {
		stopWorker = await startWorker(silent.started.promise);
		const followup = (await request(producer, path + '/queue', 202, {
			method: 'POST', cookie: owner,
			body: { conversationId: first.conversationId, message: fixture.stop.followup },
		})).data;
		await request(producer, saved + '/stop', 404, { method: 'POST', cookie: other });
		assert.equal((await snapshot(origin, saved, owner)).run.status, 'running');
		if (disconnect) {
			assert.ok(state.controlSockets.size > 0, 'The worker opened its control socket.');
			state.controlSuspended = true;
			for (const socket of state.controlSockets) socket.destroy();
		}
		await request(producer, saved + '/stop', 204, { method: 'POST', cookie: owner });
		const { data: pending } = await request(origin, saved + '/runs/' + followup.requestId, 200, { cookie: owner });
		assert.equal(pending.status, 'cancelled');
		if (disconnect) {
			assert.equal(silent.reply.destroyed, false, 'The provider is still open while the control link is down.');
			state.controlSuspended = false;
		}
		await bounded(silent.closed.promise, 12_000, 'The worker closed its active provider socket after Stop');
		const { data: stopped } = await request(origin, running, 200, { cookie: owner });
		assert.deepEqual(stopped, { ...first, status: 'cancelled', text: null });
		assert.deepEqual((await snapshot(origin, saved, owner)).timeline.map(item => item.content),
			[fixture.stop.message, fixture.stop.followup]);
		const fresh = (await request(producer, path + '/queue', 202, {
			method: 'POST', cookie: owner, body: { conversationId: first.conversationId, message: fixture.stop.fresh },
		})).data;
		await bounded(silent.continued.promise, 12_000, 'The same worker made a new provider call after Stop');
		const completed = await terminal(origin, saved + '/runs/' + fresh.requestId, owner);
		assert.deepEqual(completed, { ...fresh, status: 'completed', text: fixture.stop.reply });
		assert.deepEqual(state.calls.slice(callsBefore), ['silent', 'fresh']);
		assert.equal(state.failure, undefined);
	} finally {
		state.controlSuspended = false;
		silent.reply?.destroy();
		try { assert.equal((await stopWorker?.())?.code ?? 0, 0); } finally { state.silent = undefined; }
	}
}

/** Stops a live direct model call from a different Go web process and checks the saved run. */
async function verifyWebReplicaStop({ producer, operator, path, owner, state }) {
	const { data: initial } = await request(producer, path, 200, {
		method: 'POST', cookie: owner, body: { message: fixture.initial.message },
	});
	const saved = path + '/' + initial.conversationId;
	const silent = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
	state.silent = silent;
	const turn = request(producer, path, 502, {
		method: 'POST', cookie: owner, body: { conversationId: initial.conversationId, message: fixture.stop.message },
	});
	turn.catch(() => {});
	try {
		await bounded(silent.started.promise, 8_000, 'The web replica reached the silent provider');
		const { run } = await snapshot(operator, saved, owner);
		assert.equal(run.status, 'running');
		await request(operator, saved + '/stop', 204, { method: 'POST', cookie: owner });
		await bounded(silent.closed.promise, 4_000, 'The other web process closed the live provider request');
		await turn;
		const stopped = await snapshot(operator, saved, owner);
		assert.equal(stopped.run.aiRequestId, run.aiRequestId);
		assert.equal(stopped.run.status, 'cancelled');
		assert.deepEqual(stopped.timeline.map(item => item.content), [fixture.initial.message, fixture.initial.reply, fixture.stop.message]);
		assert.equal(state.failure, undefined);
	} finally {
		silent.reply?.destroy();
		await turn.catch(() => {});
		state.silent = undefined;
	}
}

/** Runs the same owner, queue, restart and recovery scenario through one packaged Notes process. */
async function exercise(edition, ca, providerBase, page, tls) {
	const schema = 'db3_notes_context_' + randomBytes(8).toString('hex');
	const directory = resolve(root, edition.name);
	const appDatabase = new URL(database);
	appDatabase.pathname = '/' + schema;
	const port = String(await availablePort());
	const backend = 'http://127.0.0.1:' + port;
	const origin = page && edition.name === 'TypeScript' ? await notesReleaseOrigin(Number(port), tls) : backend;
	const endpoint = providerBase + '/' + edition.name + '/v1';
	const state = {
		calls: [], overflowReached: Promise.withResolvers(), overflowGate: Promise.withResolvers(),
		recoveryStarted: Promise.withResolvers(), missed: Promise.withResolvers(),
		recoveryGates: Array.from({ length: fixture.recover.segments.length + 1 }, () => Promise.withResolvers()),
		controlSockets: new Set(), controlSuspended: false,
	};
	states.set(edition.name, state);
	await mkdir(directory);
	const relayToken = randomBytes(32).toString('base64url');
	const relayPort = await traceRelay(backend, relayToken, state);
	const env = {
		...process.env, NODE_ENV: page && edition.name === 'TypeScript' ? 'production' : 'test',
		APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: appDatabase.toString(), DB3_DEMO_DATABASE_URL: appDatabase.toString(),
		DB3_DATABASE_DSN: `${auth.user}:${auth.password}@tcp(127.0.0.1:${auth.port})/${schema}?parseTime=true`,
		DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: port, DB3_NOTES_FILES: resolve(directory, 'files'),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_DEMO_AI_MODE: 'live', DB3_AI_API_KEY: 'notes-context-limit-fixture', DB3_AI_MODEL: fixture.model, DB3_AI_BASE_URL: endpoint, DB3_AI_CA_FILE: ca,
		OPENAI_API_KEY: 'notes-context-limit-fixture', OPENAI_MODEL: fixture.model, OPENAI_BASE_URL: endpoint, OPENAI_AGENTS_TRACING_DISABLED: 'true',
		DB3_NOTES_COMPACT_AFTER_TOKENS: String(fixture.threshold), DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_REALTIME_TOKEN: relayToken, DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	const workerEnv = { ...env, DB3_NOTES_REALTIME_URL: `http://127.0.0.1:${relayPort}/fixture-publish` };
	if (edition.name === 'Rust') workerEnv.DB3_NOTES_QUEUE_PUSH_ONLY = '1';
	let stop;
	let stopWorker;
	const viewers = [];
	let viewer;
	let revokedViewer;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		const host = { ...edition, env };
		/** Starts a dedicated worker that can keep claiming after the current turn settles. */
		function startWorker(ready = edition.workerReady) {
			return start({ ...host, env: workerEnv, name: edition.name + ' worker',
				args: edition.worker.filter(argument => argument !== '--once'), ready });
		}
		/** Drains an admitted delivery through a replacement edition worker. */
		async function work(url, cookie, observe) {
			let once;
			if (edition.once) {
				once = runFile(edition.command, edition.worker, { cwd: edition.cwd, env: workerEnv, timeout: 60_000, killSignal: 'SIGKILL' });
				once.catch(() => {});
			} else {
				stopWorker = await startWorker();
			}
			try { await observe?.(); } finally { await once; }
			const outcome = await terminal(origin, url, cookie);
			assert.equal((await stopWorker?.())?.code ?? 0, 0);
			stopWorker = undefined;
			return outcome;
		}
		stop = await start(host);
		const owner = await register(origin, ownerEmail);
		const other = await register(origin, 'another@example.test');
		if (edition.name === 'Go') await verifyControlAccess(backend, owner);
		const note = (await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note })).data.note.id;
		const path = `/api/notes/${note}/conversation`;
		const initial = (await request(origin, path, 200, { method: 'POST', cookie: owner, body: { message: fixture.initial.message } })).data;
		assert.equal(initial.text, fixture.initial.reply);
		const id = initial.conversationId;
		const saved = `${path}/${id}`;
		const queue = `${path}/queue`;
		const { data: list } = await request(origin, path, 200, { cookie: owner });
		assert.deepEqual(list.conversations.map(({ id, title }) => ({ id, title })), [{ id, title: fixture.initial.message }]);
		await request(origin, path, 404, { cookie: other });
		const recent = await snapshot(origin, saved, owner, 'view=conversation&limit=1');
		assert.equal(recent.conversationId, id);
		assert.equal(recent.run.aiRequestId, initial.requestId);
		assert.equal(recent.run.status, 'completed');
		assert.equal(recent.run.attempt, 1);
		assert.ok(recent.run.startedAt && recent.run.completedAt);
		assert.deepEqual(recent.timeline.map(item => item.content), [fixture.initial.reply]);
		assert.ok(Number.isSafeInteger(recent.older));
		const { data: older } = await request(origin, `${saved}/history?view=conversation&before=${recent.older}`, 200, { cookie: owner });
		assert.deepEqual(older.timeline.map(item => item.content), [fixture.initial.message]);
		assert.equal(older.older, null);
		await request(origin, saved + '/history?before=9007199254740992', 400, { cookie: owner });
		await request(origin, saved + '/snapshot?view=admin', 400, { cookie: owner });
		await request(origin, saved + '/snapshot?view=conversation&view=status', 400, { cookie: owner });
		await request(origin, saved + '/snapshot', 404, { cookie: other });
		const refused = { method: 'POST', cookie: owner, idempotencyKey: 'attempt-before-recovery', body: { conversationId: id, message: fixture.overflow } };
		const rejected = (await request(origin, queue, 202, refused)).data;
		const runPath = `${saved}/runs/${rejected.requestId}`;
		const enqueued = await snapshot(origin, saved, owner, 'view=status');
		assert.deepEqual(enqueued.timeline, []);
		assert.equal(enqueued.older, null);
		assert.equal(enqueued.run.aiRequestId, rejected.requestId);
		assert.equal(enqueued.run.status, 'queued');
		assert.equal(enqueued.run.attempt, 0);
		assert.equal(enqueued.run.startedAt, null);
		const failed = await work(runPath, owner, async () => {
			const timer = new AbortController();
			try {
				await Promise.race([
					state.overflowReached.promise,
					delay(8_000, undefined, { signal: timer.signal }).then(() => assert.fail('The worker did not reach the blocked provider.')),
				]);
				const active = await snapshot(origin, saved, owner);
				assert.equal(active.run.aiRequestId, rejected.requestId);
				assert.equal(active.run.status, 'running');
				assert.equal(active.run.attempt, 1);
				assert.ok(active.run.startedAt);
				assert.equal(active.run.completedAt, null);
				assert.deepEqual(active.timeline.map(item => item.content), [fixture.initial.message, fixture.initial.reply, fixture.overflow]);
			} finally {
				timer.abort();
				state.overflowGate.resolve();
			}
		});
		assert.deepEqual(failed, { ...rejected, status: 'failed', text: null, error: fixture.queuedError });
		const { data: usage } = await request(origin, runPath + '/usage', 200, { cookie: owner });
		assert.equal(usage.inputTokens, fixture.usage.input_tokens + fixture.rejectedUsage.input_tokens);
		await request(origin, runPath, 404, { cookie: other });
		const differentNote = (await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner,
			body: { title: 'Separate note', body: 'This note has no matching conversation.' } })).data.note.id;
		await request(origin, `/api/notes/${differentNote}/conversation/${id}/runs/${rejected.requestId}`, 404, { cookie: owner });
		await request(origin, `/api/notes/${differentNote}/conversation/${id}/snapshot`, 404, { cookie: owner });
		if (edition.once) {
			const [active] = await admin.query(`SELECT id FROM ${schema}.jobs WHERE id=?`, [rejected.jobId]);
			assert.deepEqual(active, [], 'An oversized request must leave the active queue.');
		} else {
			const [[delivery]] = await admin.query(`SELECT attempts,${edition.state} AS state FROM ${schema}.${edition.jobs} WHERE id=?`, [rejected.jobId]);
			assert.deepEqual({ ...delivery }, { attempts: 1, state: 'failed' });
		}
		assert.deepEqual(state.calls, ['initial', 'tool', 'overflow']);
		assert.equal(state.failure, undefined);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		assert.deepEqual((await request(origin, runPath, 200, { cookie: owner })).data, failed);
		const restored = await snapshot(origin, saved, owner);
		assert.equal(restored.run.aiRequestId, rejected.requestId);
		assert.equal(restored.run.status, 'failed');
		assert.equal(restored.run.attempt, 1);
		assert.deepEqual(restored.run.error, fixture.queuedError);
		assert.equal(restored.timeline.at(-1).content, fixture.overflow);
		assert.equal(restored.timeline[1].id, recent.timeline[0].id);
		assert.deepEqual((await request(origin, queue, 202, refused)).data, rejected);
		if (page) {
			await openNotesAssistant(page, origin, owner, fixture.note.title, id);
			await page.getByText('The model reached its context limit. Send a shorter follow-up to continue.', { exact: true }).waitFor();
		}
		const resumed = page ? await sendNotesQuestion(page, path, fixture.recover.message) :
			(await request(origin, queue, 202, { method: 'POST', cookie: owner, idempotencyKey: 'explicit-recovery',
				body: { conversationId: id, message: fixture.recover.message } })).data;
		assert.equal(resumed.conversationId, id);
		assert.notEqual(resumed.requestId, rejected.requestId);
		const transport = createNotesSocket(origin, owner, id, 'conversation');
		const statusFrames = [];
		const contextUpdate = Promise.withResolvers();
		const statusSocket = createNotesSocket(origin, owner, id, 'status', frame => {
			statusFrames.push(frame);
			if (frame.aiRequestId === resumed.requestId && frame.event.type === 'context.changed') contextUpdate.resolve(frame.event.context);
		});
		const strangerFrames = [];
		const stranger = createNotesSocket(origin, other, id, 'conversation', frame => strangerFrames.push(frame));
		const { cookie: revokedCookie } = await request(origin, '/api/login', 200, { method: 'POST', body: { email: ownerEmail, password } });
		assert.ok(revokedCookie && revokedCookie !== owner);
		const revokedDeltas = [];
		const revoked = createNotesSocket(origin, revokedCookie, id, 'conversation', frame => {
			if (frame.event.type === 'text.delta') revokedDeltas.push(frame);
		});
		viewers.push(transport, statusSocket, stranger, revoked);
		statusSocket.connect();
		stranger.connect();
		viewer = createNotesViewer(origin, owner, path, transport);
		revokedViewer = createNotesViewer(origin, revokedCookie, path, revoked);
		await Promise.all([viewer.open(id), revokedViewer.open(id)]);
		await bounded(Promise.all([transport.subscribed, statusSocket.subscribed, stranger.denied, revoked.subscribed]),
			8_000, 'Notes channel permissions');
		const [prefix, , suffix] = fixture.recover.segments;
		let itemId;
		const completed = await work(`${saved}/runs/${resumed.requestId}`, owner, async () => {
			try {
				await bounded(state.recoveryStarted.promise, 8_000, 'Notes worker entered live model call');
				const running = current => current.snapshot?.run?.aiRequestId === resumed.requestId &&
					current.snapshot.run.status === 'running' && current.connection === 'connected' && !current.synchronizing;
				await Promise.all([viewUntil(viewer, running, 'Worker announced the running turn'),
					viewUntil(revokedViewer, running, 'Second session loaded the same saved run')]);
				await request(origin, '/api/logout', 200, { method: 'POST', cookie: revokedCookie });
				state.recoveryGates[0].resolve();
				const first = await viewUntil(viewer, current => current.snapshot?.timeline.some(item => item.streaming && item.content === prefix),
					'First live Assistant text');
				itemId = first.snapshot.timeline.find(item => item.streaming && item.content === prefix).id;
				if (page) await waitForNotesAnswer(page, prefix, true);
				await viewUntil(revokedViewer, current => current.connection === 'denied' && current.snapshot === null,
					'Revoked session cleared the private snapshot before receiving live text');
				assert.equal((await stop()).code, 0);
				stop = undefined;
				await viewUntil(viewer, current => current.connection === 'disconnected', 'Browser observed web replacement');
				state.recoveryGates[1].resolve();
				assert.equal(await bounded(state.missed.promise, 8_000, 'Worker emitted a delta while web was down'), 503);
				const browserRefresh = page && waitForBrowserSnapshot(page, saved);
				browserRefresh?.catch(() => {});
				stop = await start(host);
				const reattached = await viewUntil(viewer, current => transport.subscriptions >= 2 && running(current), 'Browser reloaded active history after reconnect');
				assert.ok(reattached.snapshot.timeline.every(item => item.id !== itemId));
				await statusSocket.waitForSubscription(2);
				await browserRefresh;
				state.recoveryGates[2].resolve();
				await viewUntil(viewer, current => current.snapshot?.timeline.some(item => item.id === itemId && item.content === suffix && item.streaming),
					'Live text resumed under its original item ID');
				if (page) await waitForNotesAnswer(page, suffix, true);
				state.recoveryGates[3].resolve();
				const finished = await viewUntil(viewer, current => current.snapshot?.run?.status === 'completed' &&
					current.snapshot.timeline.some(item => item.id === itemId && item.content === fixture.recover.reply && !item.streaming),
					'The canonical saved message corrected the missed live delta');
				assert.equal(finished.snapshot.timeline.filter(item => item.id === itemId).length, 1);
				const context = await bounded(contextUpdate.promise, 8_000, 'The status view received committed model context');
				assert.deepEqual(context, finished.snapshot.context);
				assert.equal(context.inputTokens, fixture.usage.input_tokens);
				if (page) await waitForNotesAnswer(page, fixture.recover.reply, false);
			} finally {
				for (const gate of state.recoveryGates) gate.resolve();
			}
		});
		assert.deepEqual(completed, { ...resumed, status: 'completed', text: fixture.recover.reply });
		assert.ok(statusFrames.some(frame => frame.aiRequestId === resumed.requestId && frame.view === 'status'));
		assert.ok(statusFrames.every(frame => frame.event.type !== 'text.delta' && frame.itemId === null));
		assert.deepEqual(strangerFrames, []);
		assert.deepEqual(revokedDeltas, []);
		viewer.dispose();
		viewer = undefined;
		revokedViewer.dispose();
		revokedViewer = undefined;
		assert.deepEqual((await request(origin, runPath, 200, { cookie: owner })).data, failed);
		const legacy = await request(origin, path, 502, { method: 'POST', cookie: owner, body: { conversationId: id, message: fixture.direct } });
		assert.deepEqual(legacy.data, fixture.directError);
		const { data: history } = await request(origin, saved, 200, { cookie: owner });
		assert.deepEqual(history.messages.map(message => message.text), [
			fixture.initial.message, fixture.initial.reply, fixture.overflow, fixture.recover.message, fixture.recover.reply, fixture.direct,
		]);
		assert.deepEqual(state.calls, ['initial', 'tool', 'overflow', 'recover', 'legacy']);
		assert.equal(state.failure, undefined);
		// The combined fixture sends many requests from one IP. Begin the stop case with a fresh web rate-limit window.
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		const differentPath = `/api/notes/${differentNote}/conversation`;
		await verifyProviderStop({ origin, path: differentPath, owner, other, state, startWorker });
		if (edition.name === 'Go') {
			await verifyProviderStop({ origin, path: differentPath, owner, other, state, startWorker, disconnect: true });
			console.log('go reconciled a committed Stop after its worker control socket reconnected');
			const replicaPort = String(await availablePort());
			const replica = `http://127.0.0.1:${replicaPort}`;
			const stopReplica = await start({ ...host, name: 'go web replica',
				env: { ...workerEnv, PORT: replicaPort, APP_ORIGIN: replica } });
			try {
				await verifyProviderStop({ origin, producer: replica, path: differentPath, owner, other, state, startWorker });
				await verifyWebReplicaStop({ producer: replica, operator: origin, path: differentPath, owner, state });
				await verifyWebReplicaStop({ producer: origin, operator: replica, path: differentPath, owner, state });
				console.log('go relayed committed stops in both directions between web replicas and to a separate worker');
			} finally {
				assert.equal((await stopReplica()).code, 0);
			}
		}
		console.log(`${edition.name} stopped an active provider call in a separate worker and cancelled its waiting follow-up`);
		const waitingQueue = differentPath + '/queue';
		const head = (await request(origin, waitingQueue, 202, { method: 'POST', cookie: owner,
			body: { message: 'Wait for a worker.' } })).data;
		await request(origin, waitingQueue, 202, { method: 'POST', cookie: owner,
			body: { conversationId: head.conversationId, message: 'Keep this as a follow-up.' } });
		const waiting = await snapshot(origin, `/api/notes/${differentNote}/conversation/${head.conversationId}`, owner);
		assert.equal(waiting.run.aiRequestId, head.requestId);
		assert.equal(waiting.run.status, 'queued');
		assert.equal(waiting.queued, 1);
		assert.equal(waiting.timeline.length, 2);
		if (page) await verifyNotesAssistantNavigation(page, { origin, collection: path, title: fixture.note.title,
			conversation: id, reply: fixture.recover.reply });
		console.log(`${edition.name} reconnected during an active worker turn and reconciled live output with saved history`);
		if (page) console.log(`${edition.name} browser sent, retried, recovered, reopened and stopped a Notes conversation`);
	} finally {
		state.overflowGate.resolve();
		for (const gate of state.recoveryGates) gate.resolve();
		viewer?.dispose();
		revokedViewer?.dispose();
		try { await page?.goto('about:blank', { timeout: 5_000 }).catch(() => {}); } finally {
			try { await Promise.all(viewers.map(transport => transport.close())); } finally {
				try { await stopWorker?.(); } finally {
					try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
				}
			}
		}
	}
}

try {
	const ca = resolve(root, 'local-provider.pem');
	const key = resolve(root, 'local-provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', ca], { cwd: root, stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await serve(http(respond));
	const tls = { key: await readFile(key), cert: await readFile(ca, 'utf8') };
	const trusted = 'https://127.0.0.1:' + await serve(https(tls, respond));
	const binaries = notesFixtureBinaries(go, rust, root, { rustDefaults: withBrowser });
	const workers = {
		TypeScript: { once: true, worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'default'] },
		Go: { worker: ['queue:work', '--queue=notes-ai'], jobs: 'db3_go_jobs', state: 'state' },
		Rust: { worker: ['queue:work', '--queue=default', '--interval=60000'], jobs: 'db3_queue_jobs', state: 'status' },
	};
	let page;
	if (withBrowser) {
		const { cwd: starter } = typescriptNotesProject();
		setDefaultCACertificates([...getCACertificates('default'), tls.cert]);
		prepare('TypeScript Notes assistant bundle', 'npm', ['run', 'build:notes-assistant'], starter);
		prepare('TypeScript Notes browser build', 'npm', ['exec', '--', 'vite', 'build', '--configLoader', 'runner'], starter);
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-assistant-browser'), {
			headless: true, viewport: { width: 420, height: 840 }, ignoreHTTPSErrors: true,
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(15_000);
	}
	admin = await createConnection(auth);
	for (const web of notesWebRoles(go, rust, binaries)) {
		const edition = { workerReady: 'Notes MariaDB queue relay ready.', ...web, ...workers[web.name] };
		await verifyCompatibilityCase(caseId, edition.name,
			() => exercise(edition, ca, edition.name === 'Go' ? trusted : plain, page, tls));
	}
} finally {
	try { await browser?.close(); } finally {
		try { await admin?.end(); } finally {
			try {
				for (const socket of proxiedSockets) socket.destroy();
				await Promise.all(providers.map(server => new Promise(resolveClose => {
					server.close(resolveClose);
					server.closeAllConnections();
				})));
			} finally { await rm(root, { recursive: true, force: true }); }
		}
	}
}
