import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withNotesBilling as withNotes } from './notes-billing-fixture.mjs';
import { createNotesSocket } from './notes-conversation-viewer.mjs';
import { availablePort, bounded, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && !extra.length, 'Supply the Go and Rust checkouts.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-compaction-v1.json', import.meta.url), 'utf8'));
const initialKey = 'compaction-fixture-original';
const rotatedKey = 'compaction-fixture-rotated';
const run = promisify(execFile);
const roles = {
	TypeScript: { web: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', worker: ['--import', 'tsx', 'server/queue.ts'], queue: 'default' },
	Go: { web: ['-role=web'], ready: 'db3 Go Notes ready at', worker: [], queue: 'notes-ai' },
	Rust: { web: ['--web'], ready: 'db3 Rust demo ready at', worker: [], queue: 'default' },
};

/** Emits a native Responses stream, holding the compacting item until a second turn is admitted. */
async function respond(reply, index, output, usage, pause) {
	const response = { id: 'response_' + index, object: 'response', created_at: 1, model: fixture.model,
		status: 'completed', output, usage, error: null };
	let sequence = 0;
	/** Serializes one event in the order a Responses client receives it. */
	function emit(type, details) {
		reply.write('data: ' + JSON.stringify({ type, sequence_number: sequence++, ...details }) + '\n\n');
	}
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	emit('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } });
	for (const [output_index, item] of output.entries()) {
		emit('response.output_item.added', { output_index, item });
		if (item.type === 'compaction') await pause;
		if (reply.destroyed) return;
		emit('response.output_item.done', { output_index, item });
	}
	emit('response.completed', { response });
	reply.end();
}

/** Simulates the original and rotated provider accounts on an owned loopback listener. */
async function provider(directory, tls) {
	const compact = Promise.withResolvers();
	const toolEntered = Promise.withResolvers();
	const finishTool = Promise.withResolvers();
	let calls = 0;
	let failure;
	/** Validates the request prefix and supplies the next answer for this fixture. */
	async function handle(incoming, reply) {
		try {
			assert.equal(incoming.method, 'POST');
			assert.equal(incoming.url, '/v1/responses');
			const chunks = [];
			for await (const chunk of incoming) chunks.push(chunk);
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			const index = calls++;
			assert.ok(index <= 3, 'Unexpected extra provider call.');
			assert.equal(incoming.headers.authorization, 'Bearer ' + (index === 3 ? rotatedKey : initialKey));
			assert.equal(body.model, fixture.model);
			assert.equal(body.store, false);
			assert.equal(body.stream, true);
			assert.deepEqual(body.context_management, [{ type: 'compaction', compact_threshold: fixture.threshold }]);
			assert.ok(body.include.includes('reasoning.encrypted_content'));
			const wire = JSON.stringify(body.input);
			if (index === 0) {
				assert.ok(wire.includes(fixture.first.message) && !wire.includes(fixture.later.message));
				assert.ok(!wire.includes(fixture.checkpoint.encrypted_content));
				await respond(reply, index, [fixture.checkpoint, fixture.reasoning, fixture.tool], fixture.usage, compact.promise);
				return;
			}
			if (index < 3) {
				assert.deepEqual(body.input.slice(0, 2), [fixture.checkpoint, fixture.reasoning]);
				assert.ok(body.input.some(item => item.type === 'function_call' && item.call_id === fixture.tool.call_id));
				assert.equal(wire.split(fixture.checkpoint.encrypted_content).length, 2);
				assert.equal(body.input.filter(item => item.type === 'function_call_output').length, 1);
				assert.ok(wire.includes(fixture.note.body) && !wire.includes(fixture.first.message));
				if (index === 1) {
					assert.ok(!wire.includes(fixture.later.message));
					toolEntered.resolve();
					await finishTool.promise;
				} else {
					assert.equal(wire.split(fixture.later.message).length, 2);
					assert.ok(wire.includes(fixture.first.reply));
				}
			} else {
				assert.ok(!wire.includes(fixture.checkpoint.encrypted_content) && !wire.includes(fixture.reasoning.encrypted_content));
				assert.ok(wire.includes(fixture.first.message) && wire.includes(fixture.later.reply) && wire.includes(fixture.rotated.message));
			}
			if (reply.destroyed) return;
			const turn = [null, fixture.first, fixture.later, fixture.rotated][index];
			const item = { id: 'message_' + index, type: 'message', role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text: turn.reply, annotations: [] }] };
			const input = index === 1 ? fixture.context.first.inputTokens : fixture.context.later.inputTokens;
			const usage = index === 3 ? null : { input_tokens: input, output_tokens: 5, total_tokens: input + 5 };
			await respond(reply, index, [item], usage);
		} catch (error) {
			failure = error;
			if (reply.headersSent) reply.destroy();
			else reply.writeHead(500).end();
		}
	}
	const cert = join(directory, 'provider.pem');
	const key = join(directory, 'provider.key');
	if (tls) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const server = tls ? https({ key: await readFile(key), cert: await readFile(cert) }, handle) : http(handle);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		url: (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port + '/v1', cert: tls ? cert : '',
		toolEntered: toolEntered.promise, admitFollowUp: compact.resolve, finishFirst: finishTool.resolve,
		/** Checks provider assertions and the logical number of provider calls. */
		verify() {
			assert.ifError(failure);
			assert.equal(calls, 4);
		},
		/** Releases any paused frames and closes this fixture's provider connections. */
		async close() {
			compact.resolve();
			finishTool.resolve();
			const closed = new Promise(done => server.close(done));
			server.closeAllConnections();
			await closed;
		},
	};
}

/** Verifies live compaction, private checkpoint recovery and queued ordering through normal Notes roles. */
async function exercise({ edition, env, root, schema }) {
	const directory = join(root, schema);
	await mkdir(directory);
	const model = await provider(directory, edition.name === 'Go');
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const role = roles[edition.name];
	const environment = { ...env, HOST: '127.0.0.1', APP_ORIGIN: origin, PORT: port, DB3_DEMO_PORT: port,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_NOTES_FILES: directory, DB3_DEMO_DATA_ROOT: directory,
		NO_PROXY: '127.0.0.1', DB3_DEMO_AI_MODE: 'live', DB3_AI_BASE_URL: model.url, DB3_AI_CA_FILE: model.cert,
		DB3_AI_MODEL: fixture.model, DB3_AI_API_KEY: initialKey, OPENAI_BASE_URL: model.url, OPENAI_MODEL: fixture.model,
		OPENAI_API_KEY: initialKey, OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_PROVIDER_CHAIN: 'openai',
		DB3_NOTES_ASSISTANT_PROVIDERS: '[{"provider":"openai"}]', DB3_NOTES_WEB_SEARCH_MAX_CALLS: '',
		DB3_NOTES_CONTEXT_WINDOW_TOKENS: String(fixture.windowTokens), DB3_NOTES_COMPACT_AFTER_TOKENS: String(fixture.threshold),
		DB3_NOTES_AI_CREDITS: '', DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '', DB3_NOTES_AI_OUTPUT_BUDGET: '', QUEUE_WORKER: 'false',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_REALTIME_TOKEN: randomBytes(32).toString('base64url') };
	/** Starts the normal web role with the selected provider account. */
	function web(overrides = {}) {
		return start({ ...edition, args: role.web, ready: role.ready, env: { ...environment, ...overrides } });
	}
	/** Runs one waiting delivery in a fresh worker process. */
	function work() {
		return run(edition.command, [...role.worker, 'queue:work', '--once', '--queue', role.queue], {
			cwd: edition.cwd, env: { ...environment, DB3_NOTES_REALTIME_URL: origin + '/_internal/realtime/publish' },
			timeout: 45_000, killSignal: 'SIGKILL',
		});
	}
	/** Creates an ordinary note owner's session. */
	async function register(email) {
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Compaction test', email, password: 'fixture-compaction-password' },
		});
		return cookie;
	}
	let stop, socket, running;
	try {
		stop = await web();
		const owner = await register('compaction-owner@example.test');
		const other = await register('compaction-stranger@example.test');
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
		const collection = '/api/notes/' + note.id + '/conversation';
		const queued = collection + '/queue';
		const admission = { method: 'POST', cookie: owner, body: { message: fixture.first.message }, idempotencyKey: 'compact-original' };
		const { data: first } = await request(origin, queued, 202, admission);
		assert.deepEqual((await request(origin, queued, 202, admission)).data, first);
		await request(origin, queued, 409, { ...admission, body: { message: fixture.later.message } });
		const saved = collection + '/' + first.conversationId;
		/** Reads the authorized conversation while the provider is held open. */
		async function history() {
			return (await request(origin, saved, 200, { cookie: owner })).data;
		}
		assert.equal((await history()).context, null);
		await request(origin, saved, 404, { cookie: other });
		const compacting = Promise.withResolvers();
		socket = createNotesSocket(origin, owner, first.conversationId, 'conversation', frame => {
			if (frame.event.type === 'context.changed' && frame.event.context.status === 'compacting') compacting.resolve(frame.event.context);
		});
		socket.connect();
		await bounded(socket.subscribed, 10_000, 'Authorized compaction subscription');
		running = work();
		const prematureExit = running.then(() => { throw new Error(edition.name + ' worker exited before the paused response completed.'); });
		assert.deepEqual(await bounded(Promise.race([compacting.promise, prematureExit]), 12_000, 'Live compaction frame'), fixture.context.compacting);
		assert.deepEqual((await history()).context, fixture.context.compacting);
		const { data: later } = await request(origin, queued, 202, { method: 'POST', cookie: owner, idempotencyKey: 'compact-follow-up',
			body: { message: fixture.later.message, conversationId: first.conversationId } });
		model.admitFollowUp();
		await bounded(Promise.race([model.toolEntered, prematureExit]), 12_000, 'Compacted continuation with tool result');
		assert.deepEqual((await history()).context, fixture.context.compacted);
		model.finishFirst();
		await running;
		assert.deepEqual((await history()).context, fixture.context.first);
		await socket.close();
		socket = undefined;
		assert.equal((await stop()).code, 0);
		stop = await web();
		assert.deepEqual((await history()).context, fixture.context.first);
		await work();
		const { data: followUp } = await request(origin, saved + '/runs/' + later.requestId, 200, { cookie: owner });
		assert.deepEqual(followUp, { ...later, status: 'completed', text: fixture.later.reply });
		const prior = await history();
		assert.deepEqual(prior.context, fixture.context.later);
		assert.deepEqual(prior.messages.map(message => message.text).sort(),
			[fixture.first.message, fixture.first.reply, fixture.later.message, fixture.later.reply].sort());
		assert.ok(!JSON.stringify(prior).includes(fixture.checkpoint.encrypted_content));
		assert.ok(!JSON.stringify(prior).includes(fixture.reasoning.encrypted_content));
		assert.equal((await stop()).code, 0);
		stop = await web({ OPENAI_API_KEY: rotatedKey, DB3_AI_API_KEY: rotatedKey, DB3_NOTES_CONTEXT_WINDOW_TOKENS: '' });
		const { data: rotated } = await request(origin, collection, 200, { method: 'POST', cookie: owner,
			body: { message: fixture.rotated.message, conversationId: first.conversationId } });
		assert.equal(rotated.text, fixture.rotated.reply);
		assert.deepEqual((await history()).context, fixture.context.rotated);
		model.verify();
		console.log(edition.name + ' Notes recovered the private compaction checkpoint after worker replacement and kept it out of the rotated account.');
	} finally {
		model.admitFollowUp();
		model.finishFirst();
		try { await running?.catch(() => {}); }
		finally {
			try { await socket?.close(); }
			finally { try { await stop?.(); } finally { await model.close(); } }
		}
	}
}

await withNotes(go, rust, context => verifyCompatibilityCase('ai.conversation-compaction.v1', context.edition.name, () => exercise(context)));
