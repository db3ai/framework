import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as https } from 'node:https';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { availablePort, bounded, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { withNotesBilling as withNotes } from './notes-billing-fixture.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust, 'Use test-notes-queued-state.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('./fixtures/notes-queued-state-v1.json', import.meta.url), 'utf8'));
const exec = promisify(execFile);
const model = 'gpt-5-mini';
const apiKey = 'notes-constructor-fixture';
const roles = {
	TypeScript: { web: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', worker: ['--import', 'tsx', 'server/queue.ts'], queue: 'default' },
	Go: { web: ['-role=web'], ready: 'db3 Go Notes ready at', worker: [], queue: 'notes-ai' },
	Rust: { web: ['--web'], ready: 'db3 Rust demo ready at', worker: [], queue: 'default' },
};

/** Starts an isolated provider that can hold a turn while the web role accepts guidance. */
async function openProvider(directory, tls) {
	const observed = Promise.withResolvers();
	const release = Promise.withResolvers();
	const calls = [];
	let fault;
	/** Records real provider input and returns synthetic completed output. */
	async function respond(req, reply) {
		try {
			const chat = req.url === '/v1/chat/completions';
			assert.ok(chat || req.url === '/v1/responses');
			assert.equal(req.method, 'POST');
			assert.equal(req.headers.authorization, 'Bearer ' + apiKey);
			let raw = '';
			for await (const chunk of req) raw += chunk.toString();
			const body = JSON.parse(raw);
			calls.push(body);
			if (calls.length === 1) {
				observed.resolve(body);
				await release.promise;
			}
			const id = 'fixture_' + calls.length;
			if (chat) {
				const message = { role: 'assistant', content: fixture.answer };
				const usage = { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 };
				if (body.stream) {
					const chunk = { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: message, finish_reason: 'stop' }], usage };
					reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
				} else {
					const result = { id, object: 'chat.completion', model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage };
					reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
				}
				return;
			}
			const item = { type: 'message', id: 'item_' + id, role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text: fixture.answer, annotations: [] }] };
			const result = { id, object: 'response', created_at: 1, model, status: 'completed',
				output: [item], error: null, usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } };
			if (!body.stream) {
				reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
				return;
			}
			const events = [
				{ type: 'response.created', response: { ...result, status: 'in_progress', output: [], usage: null } },
				{ type: 'response.output_item.added', output_index: 0, item },
				{ type: 'response.output_item.done', output_index: 0, item },
				{ type: 'response.completed', response: result },
			];
			reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
			reply.end(events.map((event, sequence_number) => 'data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join(''));
		} catch (error) {
			fault = error;
			reply.writeHead(500).end();
		}
	}
	const cert = resolve(directory, 'provider.pem');
	const key = resolve(directory, 'provider.key');
	if (tls) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const server = tls ? https({ key: await readFile(key), cert: await readFile(cert) }, respond) : createServer(respond);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		base: (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port + '/v1', cert: tls ? cert : '',
		first: observed.promise, release: release.resolve, calls,
		/** Checks provider-side input assertions after the workers exit. */
		verify() { assert.ifError(fault); },
		/** Releases blocked test responses and closes only the fixture listener. */
		async close() {
			release.resolve();
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		},
	};
}

/** Reads the constructor envelope from the authoritative delivery or admission record. */
async function envelope(admin, schema, edition, accepted) {
	if (edition === 'TypeScript') {
		const [[row]] = await admin.query('SELECT payload FROM ??.jobs WHERE id=?', [schema, accepted.jobId]);
		return JSON.parse(row.payload).data.agent;
	}
	const table = edition === 'Go' ? 'db3_go_ai_queued_runs' : 'db3_ai_queued_runs';
	const key = edition === 'Go' ? 'request_id' : 'id';
	const [[row]] = await admin.query('SELECT constructor_state FROM ??.?? WHERE ??=?', [schema, table, key, accepted.requestId]);
	return JSON.parse(row.constructor_state);
}

/** Reads the followed-up root after the user's unread guidance is promoted. */
async function followup(admin, schema, edition, accepted) {
	if (edition === 'TypeScript') {
		const [rows] = await admin.query('SELECT id,payload FROM ??.jobs', [schema]);
		for (const row of rows) {
			const data = JSON.parse(row.payload).data;
			if (data?.conversationId === accepted.conversationId && data.message === fixture.guidance) {
				return { jobId: row.id, requestId: data.aiRequestId };
			}
		}
		return null;
	}
	const table = edition === 'Go' ? 'db3_go_ai_queued_runs' : 'db3_ai_queued_runs';
	const key = edition === 'Go' ? 'request_id' : 'id';
	const [[row]] = await admin.query('SELECT ?? AS requestId,job_id AS jobId FROM ??.?? WHERE conversation_id=? AND ??!=?',
		[key, schema, table, accepted.conversationId, key, accepted.requestId]);
	return row;
}

/** Runs the real producer, replacement web role and standalone queue worker. */
async function exercise({ admin, schema, edition, env, root }) {
	const directory = resolve(root, schema);
	await mkdir(directory);
	const provider = await openProvider(directory, edition.name === 'Go');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const port = new URL(origin).port;
	const role = roles[edition.name];
	const environment = {
		...env, HOST: '127.0.0.1', APP_ORIGIN: origin, PORT: port, DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), NO_PROXY: '127.0.0.1', DB3_NOTES_FILES: directory,
		DB3_DEMO_AI_MODE: 'live', DB3_AI_BASE_URL: provider.base, DB3_AI_CA_FILE: provider.cert,
		DB3_AI_MODEL: model, DB3_AI_API_KEY: apiKey, OPENAI_BASE_URL: provider.base, OPENAI_MODEL: model, OPENAI_API_KEY: apiKey,
		AI_PROVIDER_CHAIN: 'openai', AI_PROVIDER_DISABLED: '', AI_PROVIDER_OUTAGE: '', DB3_NOTES_SUMMARY_PROVIDERS: '',
		QUEUE_WORKER: 'false', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_AI_CREDITS: '',
		OPENAI_AGENTS_TRACING_DISABLED: 'true', DB3_NOTES_ASSISTANT_PROVIDERS: '[{"provider":"openai"}]',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', DB3_NOTES_WEB_SEARCH_MAX_CALLS: '',
	};
	/** Starts the application role using the same synthetic provider and saved database. */
	const web = () => start({ ...edition, args: role.web, ready: role.ready, env: environment });
	/** Claims one job through the ordinary CLI without starting an embedded web worker. */
	const work = () => exec(edition.command, [...role.worker, 'queue:work', '--once', '--queue', role.queue],
		{ cwd: edition.cwd, env: environment, timeout: 30_000, killSignal: 'SIGKILL' });
	let stop;
	let running;
	try {
		stop = await web();
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Queued constructor owner', email: 'queued-owner@example.test', password: 'Constructor fixture password !' },
		});
		const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		const path = '/api/notes/' + note.id;
		const queuePath = path + '/conversation/queue';
		const turn = { method: 'POST', cookie, body: { message: fixture.prompt }, idempotencyKey: 'constructor-state-fixture' };
		const { data: accepted } = await request(origin, queuePath, 202, turn);
		const saved = await envelope(admin, schema, edition.name, accepted);
		assert.deepEqual(saved, { format: fixture.format, version: fixture.version, name: fixture.agent,
			state: { user: user.id, scope: note.id, conversationId: null, chargeCredits: true } });
		assert.deepEqual((await request(origin, queuePath, 202, turn)).data, accepted);
		await request(origin, queuePath, 409, { ...turn, body: { message: fixture.guidance } });
		assert.equal(provider.calls.length, 0);
		await request(origin, path, 200, { method: 'PATCH', cookie, body: fixture.edited });
		assert.equal((await stop()).code, 0);
		stop = await web();

		running = work();
		const exitedBeforeProvider = running.then(({ stdout, stderr }) => {
			provider.verify();
			throw new Error(edition.name + ' worker exited before dispatch. ' + (stdout + stderr).trim().slice(-450));
		});
		const first = await bounded(Promise.race([provider.first, exitedBeforeProvider]), 18_000, edition.name + ' restored provider input');
		assert.ok(JSON.stringify(first).includes(fixture.edited.body), edition.name + ' must read the edited note');
		assert.ok(!JSON.stringify(first).includes(fixture.note.body));
		const conversation = path + '/conversation/' + accepted.conversationId;
		const steer = await request(origin, conversation + '/steer', 200, {
			method: 'POST', cookie, body: { message: fixture.guidance }, idempotencyKey: 'constructor-steering-fixture',
		});
		assert.equal(steer.data.accepted, true);
		provider.release();
		const active = await running;
		running = undefined;
		const late = await followup(admin, schema, edition.name, accepted);
		if (late) {
			assert.deepEqual(await envelope(admin, schema, edition.name, late), {
				...saved, state: { ...saved.state, conversationId: accepted.conversationId },
			});
			await work();
		}
		for (const run of late ? [accepted, late] : [accepted]) {
			const { data } = await request(origin, conversation + '/runs/' + run.requestId, 200, { cookie });
			assert.equal(data.status, 'completed');
			assert.equal(data.text, fixture.answer);
		}
		assert.ok(provider.calls.slice(1).some(call => JSON.stringify(call.input ?? call.messages ?? []).includes(fixture.guidance)),
			edition.name + ' did not deliver accepted guidance. ' + active.stdout.slice(-450));
		assert.equal(provider.calls.length, 2);

		const { data: { note: removed } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title: 'Access revoked before execution', body: fixture.note.body },
		});
		const removedPath = '/api/notes/' + removed.id;
		const { data: revoked } = await request(origin, removedPath + '/conversation/queue', 202, {
			method: 'POST', cookie, body: { message: 'This note was removed.' }, idempotencyKey: 'removed-constructor-fixture',
		});
		assert.equal((await envelope(admin, schema, edition.name, revoked)).state.scope, removed.id);
		await request(origin, removedPath, 200, { method: 'DELETE', cookie });
		await work();
		assert.equal(provider.calls.length, 2, edition.name + ' dispatched a provider call after losing access to the note');
		await request(origin, removedPath + '/conversation/' + revoked.conversationId + '/runs/' + revoked.requestId, 404, { cookie });
		provider.verify();
		console.log(edition.name + ' Notes verified registered state, current note content, idempotency, steering and revoked access.');
	} finally {
		provider.release();
		try { await running?.catch(() => {}); }
		finally { try { await stop?.(); } finally { await provider.close(); } }
	}
}

await withNotes(go, rust, context => verifyCompatibilityCase('ai.queued-constructor.v1', context.edition.name, () => exercise(context)));
