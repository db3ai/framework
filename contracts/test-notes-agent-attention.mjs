import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (!options.length || options.length === 1 && options[0] === '--browser'),
	'Supply Go and Rust checkouts, optionally with --browser.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use disposable MariaDB on IPv4 loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-attention-v1.json', import.meta.url), 'utf8'));
const people = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const root = await mkdtemp(join(tmpdir(), 'db3-notes-agent-attention-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const runFile = promisify(execFile);
const login = { host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5000 };
const listeners = [];
let providerFailure;
let admin;
let browser;

/** Sends a function-call checkpoint or final answer through the selected provider API. */
function sendResponse(reply, body, endpoint, item) {
	const id = 'resp_attention_' + randomBytes(8).toString('hex');
	const response = { id, object: 'response', created_at: 1, model: body.model,
		status: 'completed', output: [item], error: null, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } };
	if (endpoint.endsWith('/chat/completions')) {
		const tool = item.type === 'function_call';
		const message = tool
			? { role: 'assistant', content: null, tool_calls: [{ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } }] }
			: { role: 'assistant', content: item.content[0].text };
		if (!body.stream) {
			reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				id, model: body.model, choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
			}));
			return;
		}
		const delta = tool ? { ...message, tool_calls: [{ ...message.tool_calls[0], index: 0 }] } : message;
		const chunk = { id, model: body.model, object: 'chat.completion.chunk',
			choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] };
		reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
		return;
	}
	if (!body.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, output: [], status: 'in_progress', usage: null } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		'data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join(''));
}

/** Verifies the real tool was offered and its durable notice was acknowledged by the app. */
async function respond(incoming, reply) {
	try {
		assert.equal(incoming.headers.authorization, 'Bearer fixture-notes-attention');
		assert.match(incoming.url, /\/v1\/(responses|chat\/completions)$/);
		let text = '';
		for await (const part of incoming) text += part;
		const body = JSON.parse(text);
		assert.ok(body.tools.some(tool => (tool.function ?? tool).name === fixture.tool));
		const input = body.input ?? body.messages;
		const output = input.find(item => item.type === 'function_call_output' || item.role === 'tool');
		if (output) assert.deepEqual(JSON.parse(output.output ?? output.content), fixture.input.toolResult);
		const mode = JSON.stringify(input).includes(fixture.input.prompt) ? fixture.input : fixture.complete;
		const call = mode === fixture.input && !output;
		const item = call
			? { type: 'function_call', id: 'fc_attention', call_id: 'call_attention', status: 'completed',
				name: fixture.tool, arguments: JSON.stringify(fixture.input.toolArguments) }
			: { type: 'message', id: 'msg_attention', status: 'completed', role: 'assistant',
				content: [{ type: 'output_text', text: mode.answer, annotations: [] }] };
		sendResponse(reply, body, incoming.url, item);
	} catch (error) {
		providerFailure ??= error;
		reply.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Invalid fixture request.' } }));
	}
}

/** Starts an owned loopback provider using the supplied transport. */
async function listen(server) {
	listeners.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Opens one notice's actual conversation page or sends the same authorized inbox acknowledgment. */
async function readConversation(origin, cookie, note, conversation, href) {
	if (!browser) {
		await request(origin, '/api/inbox/read?noteId=' + note, 200, {
			method: 'POST', cookie, body: { subject: fixture.notification.kind + ':' + conversation },
		});
		return;
	}
	await browser.clearCookies();
	const separator = cookie.indexOf('=');
	await browser.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin }]);
	const page = await browser.newPage();
	try {
		const [read, navigation] = await Promise.all([
			page.waitForResponse(response => response.url() === origin + '/api/inbox/read?noteId=' + note &&
				response.request().method() === 'POST', { timeout: 12_000 }),
			page.goto(origin + href, { waitUntil: 'domcontentloaded' }),
		]);
		assert.equal(navigation?.status(), 200);
		assert.equal(read.status(), 200);
		assert.match(await page.locator('#timeline').textContent(), /implementation is ready for review/);
	} finally {
		await page.close();
	}
}

/** Runs one native or TypeScript worker while the loopback provider is responsive. */
async function work(edition, env, lane) {
	const args = [...edition.worker, 'queue:work', '--once', '--queue', lane];
	await runFile(edition.command, args, { cwd: edition.cwd, env, timeout: 60_000, killSignal: 'SIGKILL' });
	if (providerFailure) throw providerFailure;
}

/** Builds a scoped reference conversation and checks attention, unread state and real deferred mail. */
async function exercise(edition, provider, certificate) {
	const directory = join(root, edition.name);
	const outbox = join(directory, 'outbox');
	await mkdir(outbox, { mode: 0o700, recursive: true });
	const schema = 'notes_attention_' + randomBytes(7).toString('hex');
	const databaseUrl = new URL(database);
	databaseUrl.pathname = '/' + schema;
	const port = String(await availablePort());
	const vitePort = browser && edition.name === 'TypeScript' ? String(await availablePort()) : '';
	const origin = 'http://127.0.0.1:' + (vitePort || port);
	const env = {
		PATH: process.env.PATH, TMPDIR: directory, NODE_ENV: 'test', APP_ORIGIN: origin,
		HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: databaseUrl.href, DB3_DEMO_DATABASE_URL: databaseUrl.href,
		DB3_DATABASE_DSN: login.user + ':' + login.password + '@tcp(127.0.0.1:' + login.port + ')/' + schema + '?parseTime=true',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: join(directory, 'files'),
		DB3_NOTES_AGENT_ATTENTION: '1', DB3_NOTES_NOTIFICATION_OUTBOX: outbox,
		DB3_DEMO_AI_MODE: 'live', AI_PROVIDER_CHAIN: 'openai', OPENAI_AGENTS_TRACING_DISABLED: 'true',
		OPENAI_API_KEY: 'fixture-notes-attention', OPENAI_MODEL: 'gpt-4.1-mini', OPENAI_BASE_URL: provider + '/v1',
		DB3_AI_API_KEY: 'fixture-notes-attention', DB3_AI_MODEL: 'gpt-4.1-mini', DB3_AI_BASE_URL: provider + '/v1',
		DB3_AI_CA_FILE: certificate, QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', PLATFORM_LOG_DEVTOOLS: '0',
	};
	await admin.query('CREATE DATABASE ??', [schema]);
	let stop, stopVite;
	try {
		prepare(edition.name + ' attention migration', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env });
		if (vitePort) {
			stopVite = await start({
				name: 'Notes agent attention Vite', command: process.execPath, cwd: edition.cwd,
				processGroup: true, ready: 'Local:',
				args: ['../../node_modules/vite/bin/vite.js', '--configLoader', 'runner', '--port', vitePort, '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: port },
			});
		}
		const { cookie: owner } = await request(origin, '/api/register', 201, { method: 'POST', body: people.owner });
		const { cookie: stranger } = await request(origin, '/api/register', 201, { method: 'POST', body: people.other });
		const turns = [];
		for (const mode of [fixture.complete, fixture.input]) {
			const { data: { note } } = await request(origin, '/api/notes', 201, {
				method: 'POST', cookie: owner, body: { title: 'Agent handoff', body: 'Review the private handoff.' },
			});
			const path = '/api/notes/' + note.id + '/conversation';
			const { data: accepted } = await request(origin, path + '/queue', 202, {
				method: 'POST', cookie: owner, idempotencyKey: 'attention-fixture', body: { message: mode.prompt },
			});
			const snapshot = path + '/' + accepted.conversationId + '/snapshot';
			assert.equal((await request(origin, snapshot, 200, { cookie: owner })).data.attention, null);
			turns.push({ accepted, note: note.id, mode, snapshot });
		}
		assert.equal((await stop()).code, 0);
		stop = undefined;
		for (const _turn of turns) await work(edition, env, edition.agentLane);
		stop = await start({ ...edition, env });
		for (const { accepted, note, mode, snapshot } of turns) {
			const { data } = await request(origin, snapshot, 200, { cookie: owner });
			assert.equal(data.run.status, 'completed');
			assert.deepEqual(data.attention, {
				id: accepted.requestId + ':' + mode.kind, kind: mode.kind,
				urgency: mode.toolArguments?.urgency ?? 'normal', note: mode.toolArguments?.note ?? null,
			});
			await request(origin, snapshot, 404, { cookie: stranger });
			const { data: inbox } = await request(origin, '/api/inbox?noteId=' + note, 200, { cookie: owner });
			assert.equal(inbox.items.length, 1);
			const [item] = inbox.items;
			assert.equal(item.type, fixture.notification.kind);
			assert.equal(item.subject, fixture.notification.kind + ':' + accepted.conversationId);
			assert.equal(item.readAt, null);
			assert.equal(item.message.title, fixture.notification.titlePrefix + mode.prompt);
			assert.equal(item.message.body, mode.toolArguments?.note ?? mode.defaultNotice);
			await request(origin, '/api/inbox?noteId=' + note, 403, { cookie: stranger });
			if (mode === fixture.complete) {
				await readConversation(origin, owner, note, accepted.conversationId, item.message.action.href);
				const { data: read } = await request(origin, '/api/inbox?noteId=' + note, 200, { cookie: owner });
				assert.ok(read.items[0].readAt);
				assert.deepEqual((await request(origin, snapshot, 200, { cookie: owner })).data.attention, data.attention);
			}
		}
		const [delayed] = await admin.query('SELECT ' + edition.due + ' AS delay FROM ??.?? WHERE ??=? ORDER BY delay', [
			schema, edition.queueTable, edition.queueColumn, edition.mailLane,
		]);
		assert.equal(delayed.length, 2);
		assert.ok(delayed[0].delay <= fixture.notification.urgentMailHoldSeconds);
		assert.ok(delayed[1].delay > fixture.notification.urgentMailHoldSeconds);
		const [madeDue] = await admin.query('UPDATE ??.?? SET ' + edition.age + ' WHERE ??=?', [
			schema, edition.queueTable, edition.queueColumn, edition.mailLane,
		]);
		assert.equal(madeDue.affectedRows, 2);
		await work(edition, env, edition.mailLane);
		await work(edition, env, edition.mailLane);
		const files = (await readdir(outbox)).filter(file => file.endsWith('.json'));
		assert.equal(files.length, 1, 'Only the unread conversation sends an email.');
		const mail = JSON.parse(await readFile(join(outbox, files[0]), 'utf8'));
		assert.ok(mail.text.includes(fixture.input.toolArguments.note));
		assert.ok(mail.text.includes(origin + '/notes/assistant.html?note='));
		console.log(edition.name + ' saved agent attention with private inbox notices and sent only the unread follow-up.');
	} finally {
		try { await stopVite?.(); } finally {
			try { await stop?.(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
		}
	}
}

try {
	const key = join(root, 'provider.key');
	const certificate = join(root, 'provider.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate],
	{ stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(respond));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(certificate) }, respond));
	const editions = notesWebRoles(go, rust, notesFixtureBinaries(go, rust, root));
	if (options.includes('--browser')) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(join(root, 'codex-notes-agent-attention-browser'), { channel: 'chrome', headless: true });
	}
	admin = await createConnection(login);
	const queue = {
		TypeScript: {
			worker: ['--import', 'tsx', 'server/queue.ts'], agentLane: 'default', mailLane: 'default',
			queueTable: 'jobs', queueColumn: 'queue', due: 'available_at-UNIX_TIMESTAMP()', age: 'available_at=UNIX_TIMESTAMP()',
		},
		Go: {
			worker: [], agentLane: 'notes-ai', mailLane: 'notifications',
			queueTable: 'db3_go_jobs', queueColumn: 'queue_name', due: 'TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(6),available_at)',
			age: 'available_at=UTC_TIMESTAMP(6)',
		},
		Rust: {
			worker: [], agentLane: 'default', mailLane: 'notifications',
			queueTable: 'db3_queue_jobs', queueColumn: 'queue', due: 'FLOOR(available_at_ms/1000)-UNIX_TIMESTAMP()',
			age: 'available_at_ms=UNIX_TIMESTAMP()*1000',
		},
	};
	for (const edition of editions) {
		await verifyCompatibilityCase('ai.conversation-attention.v1', edition.name,
			() => exercise({ ...edition, ...queue[edition.name] }, edition.name === 'Go' ? secure : plain, certificate));
	}
} finally {
	try {
		try { await browser?.close(); } finally { await admin?.end(); }
	} finally {
		try {
			await Promise.all(listeners.map(server => new Promise(done => { server.close(done); server.closeAllConnections(); })));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}
