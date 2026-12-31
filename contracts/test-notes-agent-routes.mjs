import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const run = promisify(execFile);
const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && !extra.length, 'Pass the Go and Rust source checkouts.');
const route = JSON.parse(await readFile(new URL('fixtures/notes-route-tools-v1.json', import.meta.url), 'utf8'));
const inputs = JSON.parse(await readFile(new URL('fixtures/notes-route-inputs-v1.json', import.meta.url), 'utf8'));
const accounts = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-agent-routes-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
assert.equal(inputs.version, 1);
const fakeKey = 'workspace-memo-fixture-only';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.',
		worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'default'] },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', worker: ['queue:work', '--once', '--queue', 'notes-ai'] },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', worker: ['queue:work', '--once', '--queue', 'default'] },
};
const listeners = [];
let turn;
let toolContract;

/** Starts a fixture-owned provider listener bound to loopback. */
async function listen(server) {
	listeners.push(server);
	const ready = once(server, 'listening');
	server.listen(0, '127.0.0.1');
	await ready;
	return server.address().port;
}

/** Emits a synthetic tool request or assistant answer in the provider's selected format. */
function finish(reply, input, chat, session, index) {
	const step = session.steps[index];
	const id = 'resp_' + session.name + '_' + index;
	if (chat) {
		const tool = step ? { id: step.id, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.input) } } : undefined;
		const usage = { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 };
		const reason = tool ? 'tool_calls' : 'stop';
		const base = { id, model: input.model, usage };
		if (input.stream) {
			const delta = tool ? { role: 'assistant', tool_calls: [{ ...tool, index: 0 }] } : { role: 'assistant', content: session.answer };
			const data = { ...base, choices: [{ index: 0, delta, finish_reason: reason }] };
			reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n');
		} else {
			const message = tool ? { role: 'assistant', content: null, tool_calls: [tool] } : { role: 'assistant', content: session.answer };
			reply.writeHead(200, { 'Content-Type': 'application/json' })
				.end(JSON.stringify({ ...base, choices: [{ index: 0, message, finish_reason: reason }] }));
		}
		return;
	}
	const item = step
		? { type: 'function_call', id: 'item_' + id, call_id: step.id, name: step.tool, arguments: JSON.stringify(step.input), status: 'completed' }
		: { type: 'message', id: 'item_' + id, role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text: session.answer, annotations: [] }] };
	const response = { id, object: 'response', created_at: 1, model: input.model, status: 'completed', output: [item],
		usage: { input_tokens: 60, output_tokens: 10, total_tokens: 70 } };
	if (!input.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		'data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join(''));
}

/** Checks the actual provider-facing tools and the exact text delivered for previous route calls. */
async function provider(incoming, reply) {
	const session = turn;
	try {
		const chat = incoming.url === '/v1/chat/completions';
		assert.ok(session && incoming.method === 'POST' && (chat || incoming.url === '/v1/responses'), 'Unexpected provider route ' + incoming.url);
		assert.equal(incoming.headers.authorization, 'Bearer ' + fakeKey);
		const chunks = [];
		let bytes = 0;
		for await (const chunk of incoming) {
			bytes += chunk.length;
			assert.ok(bytes < 128 * 1024, 'Provider fixture input size.');
			chunks.push(chunk);
		}
		const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.equal(input.model, fixture.model);
		assert.match(chat ? input.messages.find(message => message.role === 'system')?.content : input.instructions, /this Notes workspace memo/);
		const functions = input.tools.map(tool => {
			const { name, description, parameters, strict } = chat ? tool.function : tool;
			return { name, description, parameters, strict, type: tool.type };
		});
		assert.deepEqual(functions.map(tool => tool.name), route.tools);
		for (const tool of functions) {
			assert.equal(tool.type, 'function');
			assert.equal(tool.strict, false);
			assert.ok(!Object.hasOwn(tool.parameters.properties, 'organization'));
		}
		toolContract ??= functions;
		assert.deepEqual(functions, toolContract, 'Provider received a different app route schema.');
		const index = session.index++;
		assert.ok(index <= session.steps.length, 'Unexpected provider turn.');
		const prior = [...session.history, ...session.steps.slice(0, index)];
		for (const step of prior) {
			const result = chat
				? input.messages.find(item => item.role === 'tool' && item.tool_call_id === step.id)?.content
				: input.input.find(item => item.type === 'function_call_output' && item.call_id === step.id)?.output;
			assert.equal(result, step.result, 'Provider received a different result for ' + step.id);
		}
		if (index === 0) await session.before?.();
		await session.steps[index - 1]?.verify?.();
		finish(reply, input, chat, session, index);
	} catch (error) {
		if (session) session.failure ??= error;
		reply.writeHead(422, { 'Content-Type': 'application/json' })
			.end(JSON.stringify({ error: { message: 'The loopback provider fixture rejected the request.' } }));
	}
}

/** Activates two workspaces under one actor and proves that only the admitted one can be edited. */
async function exercise({ edition, env, root }, endpoint, certificate) {
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const options = roles[edition.name];
	const settings = {
		...env, HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin, DB3_DEMO_PORT: port,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'live',
		DB3_DEMO_DATA_ROOT: resolve(root, edition.name), DB3_NOTES_FILES: resolve(root, edition.name, 'files'),
		OPENAI_API_KEY: fakeKey, OPENAI_BASE_URL: endpoint, OPENAI_MODEL: fixture.model, OPENAI_AGENTS_TRACING_DISABLED: 'true',
		DB3_AI_API_KEY: fakeKey, DB3_AI_BASE_URL: endpoint, DB3_AI_MODEL: fixture.model, DB3_AI_CA_FILE: certificate,
		AI_PROVIDER_CHAIN: '', OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_AI_CREDITS: '', DB3_NOTES_MCP_WORKSPACE: '',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_WORKSPACE_IMAGE_TOOL: '',
	};
	prepare(edition.name + ' Workspace Notes installation', edition.command,
		[...edition.prefix, 'apps:install', route.appId], edition.cwd, settings);
	const stop = await start({ ...edition, ...options, env: settings });
	const path = '/api/note-workspaces';
	try {
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.owner });
		const { cookie: stranger } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.other });
		const { data: own } = await request(origin, path, 201, { method: 'POST', cookie, body: { name: route.workspace } });
		const { data: other } = await request(origin, path, 201, { method: 'POST', cookie, body: { name: route.sibling } });
		const ownPath = path + '/' + own.workspace.id;
		const otherPath = path + '/' + other.workspace.id;
		const assistant = ownPath + '/memo-assistant';
		for (const [workspace, text] of [[ownPath, inputs.memo], [otherPath, route.siblingText]]) {
			await request(origin, workspace + '/plugin', 200, { method: 'PUT', cookie, body: { active: true } });
			await request(origin, workspace + '/memo', 200, { method: 'PUT', cookie, body: { text } });
		}
		await request(origin, assistant + '/queue', 404, { method: 'POST', cookie: stranger, body: { message: fixture.initialPrompt } });

		/** Executes a normal one-job worker invocation so each turn opens durable state in a new process. */
		async function submit(session, message, conversationId) {
			const body = { message, ...(conversationId ? { conversationId } : {}) };
			const { data: receipt } = await request(origin, assistant + '/queue', 202, { method: 'POST', cookie, body, idempotencyKey: session.name });
			const result = '/' + receipt.conversationId + '/runs/' + receipt.requestId;
			await request(origin, assistant + result, 404, { cookie: stranger });
			await request(origin, otherPath + '/memo-assistant' + result, 404, { cookie });
			turn = { ...session, index: 0 };
			const worker = await run(edition.command, options.worker, { cwd: edition.cwd, env: settings, timeout: 40_000, killSignal: 'SIGKILL' })
				.catch(error => { throw turn.failure ?? error; });
			assert.ifError(turn.failure);
			assert.equal(turn.index, session.steps.length + 1, worker.stdout + worker.stderr);
			assert.deepEqual((await request(origin, assistant + result, 200, { cookie })).data,
				{ ...receipt, status: 'completed', text: session.answer });
			return receipt;
		}

		const organization = other.workspace.id;
		const memoWindow = inputs.windows[1];
		const steps = [
			{ id: 'invalid_window', tool: 'memo', input: { query: inputs.invalidToolQuery.query }, result: inputs.invalidToolQuery.message },
			{ id: 'read_memo', tool: 'memo', input: { organization, query: memoWindow.query }, result: JSON.stringify({ text: memoWindow.text }) },
			{
				id: 'invalid_memo', tool: 'put_memo', input: { body: { text: '🐈'.repeat(1500) } }, result: fixture.tooLongText,
				/** Reads the memo after the refused call and before the successful edit. */
				async verify() {
					assert.deepEqual((await request(origin, ownPath + '/memo', 200, { cookie })).data, { text: inputs.storedMemo });
				},
			},
			{ id: 'update_memo', tool: 'put_memo', input: { organization, reason: 'Record the review', body: { text: route.toolText } },
				result: JSON.stringify({ text: route.toolText }) },
		];
		const receipt = await submit({ name: 'edit', history: [], steps, answer: fixture.initialAnswer }, fixture.initialPrompt);
		assert.deepEqual((await request(origin, ownPath + '/memo', 200, { cookie })).data, { text: route.toolText });
		await submit({
			name: 'disabled', history: steps, answer: fixture.disabledAnswer,
			steps: [{ id: 'disabled_memo', tool: 'put_memo', input: { body: { text: 'This must never be saved' } }, result: fixture.unavailableText }],
			/** Deactivates the app after admission and before the model's next tool call. */
			async before() {
				await request(origin, ownPath + '/plugin', 200, { method: 'PUT', cookie, body: { active: false } });
			},
		}, fixture.disabledPrompt, receipt.conversationId);
		await request(origin, ownPath + '/plugin', 200, { method: 'PUT', cookie, body: { active: true } });
		assert.deepEqual((await request(origin, ownPath + '/memo', 200, { cookie })).data, { text: route.toolText });
		assert.deepEqual((await request(origin, otherPath + '/memo', 200, { cookie })).data, { text: route.siblingText });
		console.log(edition.name + ' passed the queued workspace memo route contract.');
	} finally {
		turn = undefined;
		assert.equal((await stop()).code, 0);
	}
}

const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-agent-routes-'));
try {
	const key = resolve(root, 'provider.key');
	const certificate = resolve(root, 'provider.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate],
		{ stdio: 'ignore', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(provider)) + '/v1';
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(certificate) }, provider)) + '/v1';
	await withNotesDatabase(go, rust, context => verifyCompatibilityCase('ai.scoped-route-tools.v1', context.edition.name,
		() => exercise(context, context.edition.name === 'Go' ? secure : plain, certificate)));
} finally {
	try {
		await Promise.all(listeners.map(server => new Promise(closed => { server.close(closed); server.closeAllConnections(); })));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
