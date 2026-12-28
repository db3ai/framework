import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && rest.length === 0, 'Use test-notes-security-review.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-security-review-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const profiles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', table: 'ai_conversations', requests: 'ai_requests' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', table: 'db3_go_ai_conversations', requests: 'db3_go_ai_requests' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', table: 'db3_ai_conversations', requests: 'db3_ai_requests' },
};
const toolName = 'read_review_report';
const key = 'notes-security-review-fixture-only';
const report = Buffer.from('\ufeff' + fixture.report);
const digest = createHash('sha256').update(report).digest('hex');
const listeners = [];
let active;

/** Sends a synthetic function call or final answer on the real provider protocol. */
function send(reply, body, chat, toolCall, callId, responseId, args) {
	const headers = { 'Content-Type': body.stream ? 'text/event-stream' : 'application/json' };
	if (chat) {
		const call = { type: 'function', id: callId, function: { name: toolName, arguments: args } };
		const message = toolCall ? { role: 'assistant', content: null, tool_calls: [call] } : { role: 'assistant', content: fixture.response };
		const data = {
			id: responseId, model: body.model, usage: { prompt_tokens: 65, completion_tokens: 10, total_tokens: 75 },
			choices: [{ index: 0, finish_reason: toolCall ? 'tool_calls' : 'stop', ...(body.stream
				? { delta: toolCall ? { ...message, tool_calls: [{ ...call, index: 0 }] } : message }
				: { message }) }],
		};
		reply.writeHead(200, headers).end(body.stream ? `data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n` : JSON.stringify(data));
		return;
	}
	const item = toolCall
		? { type: 'function_call', id: 'item_' + responseId, name: toolName, call_id: callId, arguments: args, status: 'completed' }
		: { type: 'message', id: 'item_' + responseId, role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text: fixture.response, annotations: [] }] };
	const response = {
		id: responseId, object: 'response', model: body.model, created_at: 1, status: 'completed', output: [item],
		usage: { input_tokens: 65, output_tokens: 10, total_tokens: 75 },
	};
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, headers).end(body.stream
		? events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('')
		: JSON.stringify(response));
}

/** Verifies the agent's only function and which report bytes reached the provider. */
async function model(incoming, reply) {
	const scenario = active;
	try {
		assert.ok(scenario, 'Unsolicited provider call.');
		assert.equal(incoming.method, 'POST');
		assert.equal(incoming.headers.authorization, 'Bearer ' + key);
		const chat = incoming.url === '/v1/chat/completions';
		assert.ok(chat || incoming.url === '/v1/responses', incoming.url);
		const chunks = [];
		let size = 0;
		for await (const chunk of incoming) {
			size += chunk.length;
			assert.ok(size <= 300_000);
			chunks.push(chunk);
		}
		const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.equal(body.model, fixture.model);
		assert.equal(body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens, 1024);
		assert.equal(body.tools.length, 1);
		const fn = body.tools[0].function ?? body.tools[0];
		assert.equal(fn.name, toolName);
		assert.equal(fn.parameters.type, 'object');
		assert.deepEqual(fn.parameters.properties, {});
		assert.equal(fn.parameters.additionalProperties, false);
		const messages = chat ? body.messages : body.input;
		const ordinal = scenario.calls++;
		const callId = 'call_' + scenario.id;
		if (ordinal === 0) {
			const input = JSON.stringify(messages);
			assert.ok(input.includes(scenario.attachment) && input.includes(digest));
			assert.ok(!input.includes('Révision vérifiée') && !input.includes(fixture.otherReport));
		} else {
			assert.equal(ordinal, 1, 'Review should finish after its first evidence call.');
			const toolOutput = messages.find(message => chat
				? message.role === 'tool' && message.tool_call_id === callId
				: message.type === 'function_call_output' && message.call_id === callId);
			assert.ok(toolOutput, 'Provider continuation did not carry the reviewed evidence.');
			const data = chat ? toolOutput.content : toolOutput.output;
			if (scenario.mode === 'approved') {
				const text = typeof data === 'string' && data.startsWith('"') ? JSON.parse(data) : data;
				assert.equal(text, fixture.report);
			} else {
				assert.ok(!JSON.stringify(data).includes('Révision vérifiée'));
			}
		}
		const toolCall = scenario.mode !== 'skipped' && ordinal === 0;
		const args = scenario.mode === 'invalid-input' ? '{"extra":true}' : '{}';
		send(reply, body, chat, toolCall, callId, 'resp_' + scenario.id + '_' + ordinal, args);
	} catch (failure) {
		if (scenario) scenario.failure = failure;
		reply.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Review fixture rejected the request.' } }));
	}
}

/** Opens an owned loopback provider and records its listener for cleanup. */
async function listen(server, scheme) {
	listeners.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return scheme + '://127.0.0.1:' + server.address().port + '/v1';
}

/** Uploads the report through the normal private attachment flow. */
async function upload(origin, note, cookie, bytes) {
	const response = await fetch(origin + '/api/notes/' + note + '/attachments', {
		method: 'POST', body: bytes, signal: AbortSignal.timeout(12_000),
		headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': fixture.filename },
	});
	const body = await response.json();
	assert.equal(response.status, 201, JSON.stringify(body));
	return body.attachment.id;
}

/** Asserts durable ownership and source binding using the record behind the live receipt. */
async function verifyReceipt(admin, schema, profile, owner, note, attachment, receipt) {
	assert.equal(receipt.attachmentId, attachment);
	assert.equal(receipt.reportSha256, digest);
	assert.equal(receipt.text, fixture.response);
	assert.match(receipt.conversationId, /^[0-7][A-Z0-9]{25}$/);
	assert.match(receipt.requestId, /^[0-7][A-Z0-9]{25}$/);
	const [[saved]] = await admin.query(
		'SELECT user_id,scope_id,agent,metadata FROM ??.?? WHERE id=?', [schema, profile.table, receipt.conversationId],
	);
	assert.equal(String(saved.user_id), owner);
	assert.equal(String(saved.scope_id), note);
	assert.equal(String(saved.agent), 'SecurityReviewAgent');
	const meta = typeof saved.metadata === 'string' || Buffer.isBuffer(saved.metadata)
		? JSON.parse(String(saved.metadata)) : saved.metadata;
	assert.equal(meta.attachmentId, attachment);
	assert.equal(meta.reportSha256, digest);
	const [[recorded]] = await admin.query('SELECT conversation_id FROM ??.?? WHERE id=?', [schema, profile.requests, receipt.requestId]);
	assert.equal(String(recorded.conversation_id), receipt.conversationId);
}

/** Exercises real Notes sessions, private storage and scoped provider calls in each edition. */
async function exercise({ admin, edition, env, root, schema }, providers) {
	const profile = profiles[edition.name];
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const endpoint = edition.name === 'Go' ? providers.secure : providers.plain;
	const directory = resolve(root, schema);
	const role = {
		...env, APP_ORIGIN: origin, PORT: String(port), HOST: '127.0.0.1', DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_DATA_ROOT: directory,
		QUEUE_WORKER: 'false', DB3_NOTES_AI_CREDITS: '', DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '',
		DB3_DEMO_AI_MODE: 'live', OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_PROVIDER_CHAIN: 'openai', DB3_NOTES_ASSISTANT_PROVIDERS: '',
		OPENAI_API_KEY: key, OPENAI_BASE_URL: endpoint, OPENAI_MODEL: fixture.model,
		DB3_AI_API_KEY: key, DB3_AI_BASE_URL: endpoint, DB3_AI_MODEL: fixture.model, DB3_AI_CA_FILE: providers.cert,
		DB3_NOTES_FILES: resolve(directory, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
	};
	const stop = await start({ ...edition, ...profile, env: role });
	try {
		/** Registers one synthetic reviewer through the real identity service. */
		const register = name => request(origin, '/api/register', 201, {
			method: 'POST', body: { name, email: name + '@example.test', password: 'Security review fixture password 1!' },
		});
		const owner = await register('review-owner');
		const other = await register('other-reviewer');
		const { data: { user } } = await request(origin, '/api/me', 200, { cookie: owner.cookie });
		assert.ok(user?.id);
		/** Creates a real private note with no provider work. */
		const note = async (cookie, title) => (await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title, body: 'Private review materials.' },
		})).data.note.id;
		const id = await note(owner.cookie, 'Approved review');
		const sibling = await note(owner.cookie, 'Other review');
		const attachment = await upload(origin, id, owner.cookie, report);
		const otherFile = await upload(origin, sibling, owner.cookie, Buffer.from(fixture.otherReport));
		const path = '/api/notes/' + id + '/attachments/';
		/** Opens the authorized review endpoint without passing report text or a model selection. */
		const invoke = (file, status, options = {}) =>
			request(origin, path + file + '/security-review', status, { method: 'POST', cookie: owner.cookie, ...options });
		active = { id: 'refused', mode: 'refused', attachment, calls: 0 };
		await invoke(attachment, 401, { cookie: undefined });
		await invoke(attachment, 403, { requestOrigin: 'https://other.example.test' });
		await invoke(attachment, 404, { cookie: other.cookie });
		await invoke(otherFile, 404);
		await invoke(attachment, 400, { body: { report: fixture.otherReport } });
		for (const [bytes, status] of [
			[Buffer.from([0xff, 0x00]), 422], [Buffer.from(' \n\t'), 422],
			[Buffer.from('a'.repeat(32_001)), 413], [Buffer.from('界'.repeat(32_002)), 413],
		]) {
			await invoke(await upload(origin, id, owner.cookie, bytes), status);
		}
		assert.equal(active.calls, 0);
		assert.ifError(active.failure);

		for (const mode of ['approved', 'skipped', 'invalid-input']) {
			active = { id: mode.replace('-', '_'), mode, attachment, calls: 0 };
			const reviewed = await invoke(attachment, mode === 'approved' ? 200 : 502);
			assert.ifError(active.failure);
			if (mode === 'approved') {
				assert.equal(active.calls, 2);
				await verifyReceipt(admin, schema, profile, user.id, id, attachment, reviewed.data);
			} else {
				assert.ok(active.calls >= 1 && active.calls <= 2);
				assert.deepEqual(reviewed.data, { message: 'The security review could not be completed.' });
			}
		}
		console.log(edition.name + ' Notes verified a scoped read-only security review and its saved evidence receipt.');
	} finally {
		active = undefined;
		await stop();
	}
}

const directory = await mkdtemp(resolve(tmpdir(), 'db3-notes-review-provider-'));
try {
	const cert = resolve(directory, 'provider.pem');
	const privateKey = resolve(directory, 'provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', privateKey, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const plain = await listen(httpServer(model), 'http');
	const secure = await listen(httpsServer({ key: await readFile(privateKey), cert: await readFile(cert) }, model), 'https');
	await withNotesDatabase(go, rust, input => verifyCompatibilityCase('ai.defensive-review.v1', input.edition.name,
		() => exercise(input, { plain, secure, cert })));
} finally {
	try {
		await Promise.all(listeners.map(listener => new Promise((accept, reject) => {
			listener.close(error => error ? reject(error) : accept());
			listener.closeAllConnections();
		})));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
