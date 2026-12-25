import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createConnection } from 'mysql2/promise';
import { bounded, notesFixtureBinaries, prepare, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const parameters = process.argv.slice(2);
const dockOnly = parameters.length === 4 && parameters.at(-1) === '--dock';
const [go, rust, ...extra] = parameters.slice(dockOnly ? 1 : 0);
const consoleOnly = extra.length === 1 && extra[0] === '--console-only';
assert.ok(go && rust && (extra.length === 0 || consoleOnly || dockOnly),
	'Use test-notes-agent-run.mjs GO_CHECKOUT RUST_CHECKOUT [--console-only] or CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT --dock.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-agent-run-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-agent-run-'));
const key = resolve(root, 'loopback-key.pem');
const certificate = resolve(root, 'loopback.pem');
const states = new Map();
const servers = [];
let sql;

/** Models one physical call on the edition's configured loopback provider. */
async function respond(request, reply) {
	const [, edition, version, path, operation] = request.url.split('/');
	const state = states.get(edition);
	try {
		assert.ok(state && version === 'v1' && request.method === 'POST');
		assert.equal(request.headers.authorization, 'Bearer console-fixture-key');
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		const chat = path === 'chat' && operation === 'completions';
		assert.equal(chat, edition === 'go');
		assert.ok(chat || path === 'responses');
		assert.equal(body.model, fixture.model);
		assert.equal(body.stream, true);
		const input = chat ? body.messages : body.input;
		const instructions = chat ? input.find(item => item.role === 'system')?.content : body.instructions;
		const call = state.calls++;
		assert.ok(call < 4, 'unexpected provider call');
		const assistant = call === 3;
		const tool = assistant ? 'read_saved_note' : fixture.tool;
		assert.deepEqual(body.tools.map(tool => chat ? tool.function.name : tool.name), [tool]);
		if (assistant) {
			assert.ok(instructions.includes(fixture.savedNote.body), 'the assistant must load its owned note');
		} else {
			assert.match(instructions, /Respond in Welsh/);
			assert.match(instructions, /When asked for a count, begin with the number\./);
		}
		const inputText = JSON.stringify(input);
		if (call === 2) {
			assert.ok(inputText.includes(fixture.followUp) && inputText.includes(fixture.deltas.join('')), 'the new process must load the saved first answer');
		} else {
			assert.ok(inputText.includes(assistant ? fixture.savedNote.prompt : fixture.prompt));
		}
		if (call === 1) {
			const result = input.find(item => chat ? item.role === 'tool' : item.type === 'function_call_output');
			assert.ok(result, 'the real Notes tool must return a result');
			const value = chat ? result.content : result.output;
			assert.deepEqual(typeof value === 'string' ? JSON.parse(value) : value, fixture.result);
		}
		reply.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
		if (chat) await sendChat(reply, state, call);
		else await sendResponses(reply, state, call);
	} catch (error) {
		if (state) state.failure = error;
		if (!reply.headersSent) reply.writeHead(400, { 'Content-Type': 'application/json' });
		reply.end(JSON.stringify({ error: { message: 'Console fixture request refused.' } }));
	}
}

/** Returns the text fragments for the current simulated provider turn. */
function responseDeltas(call) {
	return [null, fixture.deltas, fixture.followUpDeltas, fixture.savedNote.deltas][call];
}

/** Holds a provider response after its first text delta until the reader advances or disconnects. */
async function pauseProvider(reply, state, firstDelta) {
	if (state.disconnected) {
		const closed = once(reply, 'close');
		firstDelta();
		await bounded(closed, 8000, 'native provider disconnect');
		state.disconnected();
		return false;
	}
	const forwarded = Promise.withResolvers();
	state.forwarded = forwarded.resolve;
	firstDelta();
	await bounded(forwarded.promise, 10_000, 'live provider delta');
	return true;
}

/** Sends an OpenAI-compatible Chat Completions tool round or incremental text response. */
async function sendChat(reply, state, call) {
	/** Writes one chunk and its optional choice, including usage-only terminal chunks. */
	function send(delta, finish = null) {
		const usage = delta === null ? { prompt_tokens: fixture.usage.inputTokens, completion_tokens: fixture.usage.outputTokens,
			total_tokens: fixture.usage.totalTokens, prompt_tokens_details: { cached_tokens: fixture.usage.cachedTokens, cache_write_tokens: 0 },
			completion_tokens_details: { reasoning_tokens: fixture.usage.reasoningTokens } } : undefined;
		reply.write(`data: ${JSON.stringify({ model: fixture.model, choices: delta === null ? [] : [{ index: 0, delta, finish_reason: finish }], usage })}\n\n`);
	}
	send({ role: 'assistant' });
	if (call === 0) {
		const args = JSON.stringify(fixture.arguments);
		send({ tool_calls: [{ index: 0, id: 'call_notes_count', type: 'function', function: { name: fixture.tool, arguments: args.slice(0, 8) } }] });
		send({ tool_calls: [{ index: 0, function: { arguments: args.slice(8) } }] });
		send({}, 'tool_calls');
	} else {
		const [first, last] = responseDeltas(call);
		if (!await pauseProvider(reply, state, () => send({ content: first }))) return;
		send({ content: last });
		send({}, 'stop');
	}
	send(null);
	reply.end('data: [DONE]\n\n');
}

/** Sends the corresponding Responses events to the Rust provider or the TypeScript SDK. */
async function sendResponses(reply, state, call) {
	const usage = { input_tokens: fixture.usage.inputTokens, output_tokens: fixture.usage.outputTokens, total_tokens: fixture.usage.totalTokens,
		input_tokens_details: { cached_tokens: fixture.usage.cachedTokens, cache_write_tokens: 0 },
		output_tokens_details: { reasoning_tokens: fixture.usage.reasoningTokens } };
	const response = { id: `resp_notes_${call}`, object: 'response', model: fixture.model, created_at: 1, status: 'completed', output: [], usage };
	let sequence = 0;
	/** Publishes one provider event immediately through the still-open HTTP response. */
	function send(type, fields) {
		reply.write(`data: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`);
	}
	send('response.created', { response: { ...response, status: 'in_progress', usage: null } });
	let item;
	if (call === 0) {
		item = { type: 'function_call', id: 'fc_notes_count', call_id: 'call_notes_count', name: fixture.tool, arguments: JSON.stringify(fixture.arguments), status: 'completed' };
		send('response.output_item.added', { output_index: 0, item });
	} else {
		const [first, last] = responseDeltas(call);
		const id = `msg_notes_${call}`;
		item = { type: 'message', id, role: 'assistant', status: 'in_progress', content: [{ type: 'output_text', text: '', annotations: [] }] };
		send('response.output_item.added', { output_index: 0, item });
		if (!await pauseProvider(reply, state, () => send('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: first }))) return;
		send('response.output_text.delta', { item_id: id, output_index: 0, content_index: 0, delta: last });
		item = { ...item, status: 'completed', content: [{ type: 'output_text', text: first + last, annotations: [] }] };
	}
	send('response.output_item.done', { output_index: 0, item });
	send('response.completed', { response: { ...response, output: [item] } });
	reply.end();
}

/** Starts a fresh executable for one command and releases the provider only after observing its first text delta. */
async function invoke(edition, state, args, expected = 0, delta) {
	const child = spawn(edition.command, [...edition.prefix, 'agents:run', ...args], { cwd: edition.cwd, env: edition.env, stdio: ['ignore', 'pipe', 'pipe'] });
	const done = new Promise((accept, reject) => { child.once('error', reject); child.once('close', accept); });
	const events = [];
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-3000); });
	const lines = createInterface({ input: child.stdout });
	lines.on('line', line => {
		let event;
		try { event = JSON.parse(line); } catch { return; }
		if (!event || typeof event.type !== 'string') return;
		events.push(event);
		if (event.type === 'text.delta' && event.delta === delta) state.forwarded?.();
	});
	try {
		assert.equal(await bounded(done, 40_000, edition.id + ' console run'), expected,
			`${edition.id} console exit. ${state.failure?.stack ?? stderr}\n${JSON.stringify(events.slice(-3))}`);
		assert.equal(state.failure, undefined);
		assert.equal(events.filter(item => ['run.completed', 'run.error'].includes(item.type)).length, 1);
		assert.equal(events.at(-1)?.type, expected === 0 ? 'run.completed' : 'run.error');
		return events;
	} finally {
		state.forwarded?.();
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			await bounded(done, 4000, 'console shutdown').catch(async () => { child.kill('SIGKILL'); await done; });
		}
		lines.close();
	}
}

/** Verifies wire fields, provider usage and the conversation accepted by the normal runner. */
function assertTurn(events, deltas, requests, tool = fixture.tool, source = 'Welsh') {
	const [start, question] = events;
	assert.equal(start.type, 'conversation.created');
	assert.ok(start.conversationId && start.aiRequestId && start.traceId);
	assert.deepEqual(start.toolDefinitions.map(definition => definition.name), [tool]);
	assert.equal(question.type, 'message.created');
	assert.equal(question.role, 'user');
	const prompt = events.find(item => item.type === 'prompt.context');
	assert.ok(prompt?.messages.some(item => item.role === 'system' && item.content.includes(source)));
	assert.deepEqual(events.filter(item => item.type === 'text.delta').map(item => item.delta), deltas);
	const answer = events.find(item => item.type === 'message.completed');
	assert.equal(answer?.content, deltas.join(''));
	const end = events.at(-1);
	assert.equal(end.finalOutput, deltas.join(''));
	assert.equal(end.conversationId, start.conversationId);
	assert.equal(end.aiRequestId, start.aiRequestId);
	assert.equal(end.traceId, start.traceId);
	assert.deepEqual(end.usage, { requests, ...Object.fromEntries(Object.entries(fixture.usage).map(([name, value]) => [name, value * requests])) });
	return end;
}

/** Checks the context emitted by the native run observers for each completed model call. */
function assertNativeContext(events, edition, count) {
	if (edition === 'typescript') return;
	const updates = events.filter(event => event.type === 'context.changed');
	assert.equal(updates.length, count);
	for (const update of updates) {
		assert.deepEqual(update.context, {
			model: fixture.model, windowTokens: null, inputTokens: fixture.usage.inputTokens,
			status: 'measured', compactions: 0,
		});
	}
}

/** Exercises a tool turn, a separate-process resume and rejected contexts against one edition's own database. */
async function verify(edition, schema) {
	const state = { calls: 0 };
	states.set(edition.id, state);
	const context = JSON.stringify(fixture.context);
	const first = await invoke(edition, state, [fixture.name, '--message', fixture.prompt, '--context', context], 0, fixture.deltas[0]);
	const completed = assertTurn(first, fixture.deltas, 2);
	assertNativeContext(first, edition.id, 2);
	const calling = first.findIndex(item => item.type === 'tool.calling');
	const success = first.findIndex(item => item.type === 'tool.success');
	assert.ok(calling > 1 && success > calling && success < first.findIndex(item => item.type === 'text.delta'));
	assert.equal(first[calling].toolName, fixture.tool);
	assert.deepEqual(first[calling].arguments, fixture.arguments);
	assert.equal(first[success].id, first[calling].id);
	assert.deepEqual(first[success].result, fixture.result);
	const resumeContext = JSON.stringify({ ...fixture.context, conversationId: 'unused-context-id' });
	const followUp = await invoke(edition, state, ['--context', resumeContext, fixture.name, '--message', fixture.followUp, '--conversation', completed.conversationId], 0, fixture.followUpDeltas[0]);
	const resumed = assertTurn(followUp, fixture.followUpDeltas, 1);
	assertNativeContext(followUp, edition.id, 1);
	assert.equal(resumed.conversationId, completed.conversationId);
	assert.notEqual(resumed.aiRequestId, completed.aiRequestId);
	const other = JSON.stringify({ ...fixture.context, user: 'another-owner' });
	await invoke(edition, state, [fixture.name, '--message', fixture.followUp, '--context', other, '--conversation', completed.conversationId], 1);
	const otherScope = JSON.stringify({ ...fixture.context, scope: 'another-excerpt' });
	await invoke(edition, state, [fixture.name, '--message', fixture.followUp, '--context', otherScope, '--conversation', completed.conversationId], 1);
	const invalid = await invoke(edition, state, [fixture.name, '--message', fixture.prompt, '--context', '{'], 1);
	assert.equal(invalid.at(-1).error.code, 'invalid_context');
	const missing = await invoke(edition, state, ['unwritten-review', '--message', fixture.prompt], 1);
	assert.equal(missing.at(-1).error.code, 'agent_unavailable');
	assert.equal(state.calls, 3);
	const saved = fixture.savedNote;
	await seedNote(edition.id, schema, saved);
	const args = ['NoteAssistant', '--message', saved.prompt, '--context'];
	await invoke(edition, state, [...args, JSON.stringify({ user: 'another-owner', scope: saved.id })], 1);
	assert.equal(state.calls, 3);
	const assistant = await invoke(edition, state, [...args, JSON.stringify({ user: saved.owner, scope: saved.id })], 0, saved.deltas[0]);
	assertTurn(assistant, saved.deltas, 1, 'read_saved_note', saved.body);
	assert.equal(state.calls, 4);
	console.log(`${edition.id} streamed Notes tool activity and resumed an owned conversation from another process`);
}

/** Checks the project runner and its saved audit through the real Dock HTTP interface. */
async function verifyDock(edition, configuration) {
	const { openNotesInDock } = await import('./notes-dock-fixture.mjs');
	const state = { calls: 0 };
	states.set(edition.id, state);
	// The TypeScript CLI loads the staged project's .env. The gate's deliberately empty
	// provider variables would otherwise override the project's synthetic configuration.
	const inherited = new Map(edition.id === 'typescript' ? Object.keys(configuration)
		.filter(key => key.startsWith('OPENAI_')).map(key => [key, process.env[key]]) : []);
	for (const key of inherited.keys()) delete process.env[key];
	let dock;
	let abandonedConversation;
	try {
		dock = await openNotesInDock(root, edition, configuration);
		const catalogue = await dock.get('/agents');
		assert.equal(catalogue.agents.find(agent => agent.name === fixture.name)?.kind, 'files+code');
		assert.equal(catalogue.agents.find(agent => agent.name === 'NoteAssistant')?.kind, edition.id === 'typescript' ? 'class' : 'code');
		const agent = '/agents/' + fixture.name;
		const first = await dock.run(agent, { message: fixture.prompt, context: fixture.context }, event => {
			if (event.type === 'text.delta' && event.delta === fixture.deltas[0]) state.forwarded?.();
		});
		const completed = assertTurn(first, fixture.deltas, 2);
		const followUp = await dock.run(agent, { message: fixture.followUp, context: fixture.context, conversationId: completed.conversationId }, event => {
			if (event.type === 'text.delta' && event.delta === fixture.followUpDeltas[0]) state.forwarded?.();
		});
		const resumed = assertTurn(followUp, fixture.followUpDeltas, 1);
		assert.equal(resumed.conversationId, completed.conversationId);
		assert.equal(state.calls, 3);
		assert.equal(state.failure, undefined);
		const { conversations } = await dock.get(agent + '/conversations?limit=20');
		const saved = conversations.find(item => item.id === resumed.conversationId);
		assert.equal(saved?.title, fixture.prompt);
		assert.equal(saved.user, fixture.context.user.id);
		assert.ok(saved.messages >= 4 && Number.isFinite(Date.parse(saved.updatedAt)));
		const { messages } = await dock.get('/conversations/' + resumed.conversationId + '/messages');
		const dialogue = messages.flatMap((message, index) => message.role === 'user' ? [{ index, content: message.content }] : []);
		assert.deepEqual(dialogue.map(message => message.content), [fixture.prompt, fixture.followUp]);
		const toolResult = messages.findIndex(item => item.role === 'tool' && item.toolName === fixture.tool && item.toolState === 'success');
		const firstAnswer = messages.findIndex(item => item.role === 'assistant' && item.content === fixture.deltas.join(''));
		assert.ok(dialogue[0].index < toolResult && toolResult < firstAnswer && firstAnswer < dialogue[1].index,
			'The first prompt, successful tool result and saved answer precede the follow-up.');
		assert.deepEqual([messages.at(-1)?.role, messages.at(-1)?.content], ['assistant', fixture.followUpDeltas.join('')]);
		const { lastRun } = await dock.get(agent + '/last-run');
		assert.equal(lastRun?.model, fixture.model);
		assert.match(lastRun.instructions, /Respond in Welsh/);
		assert.match(lastRun.instructions, /When asked for a count, begin with the number\./);
		assert.deepEqual(lastRun.tools, [fixture.tool]);
		if (edition.id !== 'typescript') abandonedConversation = await disconnectDockRun(dock, agent, edition.id);
	} finally {
		state.forwarded?.();
		try {
			await dock?.close();
		} finally {
			for (const [key, value] of inherited) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}
	if (abandonedConversation) {
		const table = edition.id === 'go' ? 'db3_go_ai_conversations' : 'db3_ai_conversations';
		const [rows] = await sql.execute(`SELECT active_request FROM ${configuration.DB_DATABASE}.${table} WHERE id=?`, [abandonedConversation]);
		assert.deepEqual(rows.map(row => row.active_request), [null], 'Dock must release the interrupted writer');
	}
	console.log(`${edition.id} Dock launched the configured processes, streamed and resumed the agent and read its saved history`);
}

/** Disconnects a real Dock client while the provider is still writing and observes upstream closure. */
async function disconnectDockRun(dock, agent, edition) {
	const stopped = Promise.withResolvers();
	const controller = new AbortController();
	const state = { calls: 0, disconnected: stopped.resolve };
	states.set(edition, state);
	let conversationId;
	await assert.rejects(dock.run(agent, { message: fixture.prompt, context: fixture.context }, event => {
		if (event.type === 'conversation.created') conversationId = event.conversationId;
		if (event.type === 'text.delta' && event.delta === fixture.deltas[0]) controller.abort();
	}, controller.signal), { name: 'AbortError' });
	assert.ok(conversationId);
	await bounded(stopped.promise, 6000, `${edition} provider cancellation`);
	assert.equal(state.failure, undefined);
	assert.equal(state.calls, 2);
	return conversationId;
}

/** Seeds a private note in the isolated edition schema so its real console loader must authorize the owner. */
async function seedNote(edition, schema, note) {
	const values = [note.id, note.owner, note.title, note.body];
	if (edition === 'go') {
		await sql.execute(`INSERT INTO ${schema}.db3_go_users(id,name,email,password_hash) VALUES(?,?,?,?)`,
			[note.owner, 'Console fixture', 'console-fixture@example.test', 'disabled-fixture-password']);
		await sql.execute(`INSERT INTO ${schema}.db3_go_notes(id,owner_id,title,body,created_at,updated_at) VALUES(?,?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP())`, values);
	} else {
		const table = edition === 'rust' ? 'demo_notes' : 'notes';
		const owner = edition === 'rust' ? 'owner' : 'owner_id';
		await sql.execute(`INSERT INTO ${schema}.${table}(id,${owner},title,body) VALUES(?,?,?,?)`, values);
	}
}

/** Opens a test-only provider listener and returns its unprivileged loopback port. */
async function serve(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

const schemas = [];
try {
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate], {
		cwd: root, stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000,
	});
	const http = await serve(createHttp(respond));
	const https = await serve(createHttps({ key: await readFile(key), cert: await readFile(certificate) }, respond));
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(resolve(go), resolve(rust), root, { rustDefaults: true });
	const editions = [
		{ name: 'TypeScript', id: 'typescript', ...typescriptNotesProject(), migrate: ['db:migrate'] },
		{ name: 'Go', id: 'go', command: goBinary, prefix: [], cwd: resolve(go), migrate: ['-migrate'] },
		{ name: 'Rust', id: 'rust', command: rustBinary, prefix: [], cwd: resolve(rust), migrate: ['--migrate'] },
	];
	const credentials = { host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5000 };
	sql = await createConnection(credentials);
	for (const edition of editions) {
		const schema = `db3_agent_cli_${randomBytes(5).toString('hex')}`;
		await sql.query('CREATE DATABASE ' + schema);
		schemas.push(schema);
		const directory = resolve(root, edition.id);
		await mkdir(directory);
		const base = edition.id === 'go' ? `https://127.0.0.1:${https}/go/v1` : `http://127.0.0.1:${http}/${edition.id}/v1`;
		const configuration = { NODE_ENV: 'test', APP_ORIGIN: 'http://127.0.0.1:3001', APP_KEY: 'base64:' + Buffer.alloc(32, 8).toString('base64'),
			DATABASE_URL: '', DB_CONNECTION: 'mariadb', DB_HOST: credentials.host, DB_PORT: String(credentials.port), DB_USER: credentials.user,
			DB_PASSWORD: credentials.password, DB_DATABASE: schema, DB3_DATABASE_DSN: '', DB3_DEMO_DATA_ROOT: directory,
			DB3_NOTES_FILES: directory, DB3_STORAGE_DISKS: '{}', DB3_NOTES_DISK: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_RECOVERY_OUTBOX: '',
			DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '', NO_PROXY: '127.0.0.1',
			DB3_DEMO_AI_MODE: 'live',
			DB3_AI_BASE_URL: base, DB3_AI_CA_FILE: certificate, DB3_AI_API_KEY: 'console-fixture-key', DB3_AI_MODEL: fixture.model,
			OPENAI_API_KEY: 'console-fixture-key', OPENAI_MODEL: fixture.model, OPENAI_BASE_URL: base, OPENAI_AGENTS_TRACING_DISABLED: 'true' };
		edition.env = { ...process.env, ...configuration };
		delete edition.env.DB3_DEMO_DATABASE_URL;
		prepare(edition.id + ' Notes migrate', edition.command, [...edition.prefix, ...edition.migrate], edition.cwd, edition.env);
		await verifyCompatibilityCase(dockOnly ? 'cloud.dock-project.v1' : 'ai.console-resume.v1', edition.name, async () => {
			if (!dockOnly) await verify(edition, schema);
			if (dockOnly || !consoleOnly && edition.id !== 'typescript') await verifyDock(edition, configuration);
		});
	}
} finally {
	for (const state of states.values()) state.forwarded?.();
	for (const server of servers) {
		const stopped = new Promise(accept => server.close(accept));
		server.closeAllConnections();
		await stopped;
	}
	try {
		if (sql) for (const schema of schemas) await sql.query('DROP DATABASE ' + schema);
	} finally {
		await sql?.end();
		await rm(root, { recursive: true, force: true });
	}
}
