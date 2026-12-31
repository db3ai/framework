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
import { availablePort, bounded, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.length === 1 && ['--images', '--workbooks'].includes(options[0])),
	'Supply the Go and Rust checkouts, optionally with --images or --workbooks.');
const withImages = options.includes('--images');
const withWorkbooks = options.includes('--workbooks');
const documents = JSON.parse(await readFile(new URL('fixtures/notes-documents-v1.json', import.meta.url), 'utf8'));
const conversations = JSON.parse(await readFile(new URL('fixtures/notes-conversations.json', import.meta.url), 'utf8'));
const exec = promisify(execFile);
const model = 'gpt-5-mini';
const key = 'fixture-first';
const rotatedKey = 'fixture-rotated';
const roles = {
	TypeScript: { web: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', worker: ['--import', 'tsx', 'server/queue.ts'], queue: 'default' },
	Go: { web: ['-role=web'], ready: 'db3 Go Notes ready at', worker: [], queue: 'notes-ai' },
	Rust: { web: ['--web'], ready: 'db3 Rust demo ready at', worker: [], queue: 'default' },
};

/** Opens a disposable OpenAI-compatible endpoint and exposes the exact received authentication and body. */
async function listen(directory, tls, handle) {
	const cert = join(directory, 'provider.pem');
	const privateKey = join(directory, 'provider.key');
	if (tls) execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', privateKey, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	let error;
	/** Bounds the request and separates the original and alternate base URLs on the same endpoint. */
	async function receive(incoming, reply) {
		try {
			assert.equal(incoming.method, 'POST');
			const pathname = new URL(incoming.url, 'http://127.0.0.1').pathname;
			const route = /^(\/alternate)?\/v1\/(files|responses|chat\/completions)$/.exec(pathname);
			assert.ok(route, 'Unexpected provider route: ' + pathname);
			const chunks = [];
			let length = 0;
			for await (const chunk of incoming) {
				length += chunk.length;
				assert.ok(length <= 512 * 1024, 'The attachment fixture exceeded its wire size limit.');
				chunks.push(chunk);
			}
			await handle(reply, {
				route: route[2], base: route[1] ? 'alternate' : 'original',
				auth: incoming.headers.authorization, type: incoming.headers['content-type'], raw: Buffer.concat(chunks),
			});
		} catch (failure) {
			error ??= failure;
			if (reply.headersSent) reply.destroy();
			else reply.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: failure.message } }));
		}
	}
	const server = tls
		? https({ key: await readFile(privateKey), cert: await readFile(cert) }, receive)
		: http(receive);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port;
	return {
		url: origin + '/v1', alternateUrl: origin + '/alternate/v1', cert: tls ? cert : '',
		/** Surfaces a protocol assertion that an application can only see as a provider error. */
		verify() { assert.ifError(error); },
		/** Closes only the test provider and the connections it owns. */
		async close() {
			const closed = new Promise(done => server.close(done));
			server.closeAllConnections();
			await closed;
		},
	};
}

/** Sends a complete model turn with the framing used by the incoming request. */
function modelReply(reply, route, streaming, index, text, calls) {
	const id = 'response_' + index;
	if (route === 'chat/completions') {
		const message = calls ? { role: 'assistant', tool_calls: calls.map(call => ({
			id: call.call_id, type: 'function', function: { name: call.name, arguments: call.arguments },
		})) } : { role: 'assistant', content: text };
		if (streaming) {
			const delta = calls ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) } : message;
			const chunk = { id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta,
				finish_reason: calls ? 'tool_calls' : 'stop' }] };
			reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
			return;
		}
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			id, model, choices: [{ index: 0, message, finish_reason: calls ? 'tool_calls' : 'stop' }],
		}));
		return;
	}
	const output = calls ?? [{ id: 'message_' + index, type: 'message', role: 'assistant', status: 'completed',
		content: [{ type: 'output_text', text, annotations: [] }] }];
	const response = { id, object: 'response', created_at: 1, model, status: 'completed', output,
		error: null, usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 } };
	if (!streaming) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const frames = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
		...output.flatMap((item, output_index) => [
			{ type: 'response.output_item.added', output_index, item },
			{ type: 'response.output_item.done', output_index, item },
		]),
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' })
		.end(frames.map((frame, sequence_number) => 'data: ' + JSON.stringify({ ...frame, sequence_number }) + '\n\n').join(''));
}

/** Reads picture parts delivered over the Responses or Chat Completions wire format. */
function images(input) {
	return input.flatMap(item => Array.isArray(item.content) ? item.content : [])
		.filter(part => part.type === 'input_image' || part.type === 'image_url')
		.map(part => typeof part.image_url === 'string' ? part.image_url : part.image_url?.url);
}

/** Confirms that a received image contains raster bytes the provider can read. */
function assertImage(value) {
	assert.equal(typeof value, 'string');
	const match = /^data:image\/(png|webp|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
	assert.ok(match, 'The received image must be a raster data URL.');
	const data = Buffer.from(match[2], 'base64');
	assert.ok(data.length > 16);
	const kind = { png: '89504e470d0a1a0a', jpeg: 'ffd8ff', webp: '52494646' }[match[1]];
	assert.ok(data.toString('hex', 0, kind.length / 2) === kind && (match[1] !== 'webp' || data.toString('ascii', 8, 12) === 'WEBP'));
}

/** Runs the regular Notes web process and a one-delivery worker against one isolated application database. */
async function withAttachmentSession({ edition, env, root, schema }, handle, use) {
	const directory = join(root, schema);
	await mkdir(directory, { recursive: true });
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const provider = await listen(directory, edition.name === 'Go', handle);
	const role = roles[edition.name];
	const settings = { ...env, HOST: '127.0.0.1', APP_ORIGIN: origin, PORT: port, DB3_DEMO_PORT: port,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_NOTES_FILES: directory, DB3_DEMO_DATA_ROOT: directory,
		NO_PROXY: '127.0.0.1', DB3_DEMO_AI_MODE: 'live', DB3_AI_CA_FILE: provider.cert, OPENAI_MODEL: model, DB3_AI_MODEL: model,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_PROVIDER_CHAIN: 'openai', DB3_NOTES_ASSISTANT_PROVIDERS: '[{"provider":"openai"}]',
		AI_PROVIDER_DISABLED: '', AI_PROVIDER_OUTAGE: '',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '', DB3_NOTES_WEB_SEARCH_MAX_CALLS: '', DB3_NOTES_AI_CREDITS: '',
		DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '', DB3_NOTES_AI_OUTPUT_BUDGET: '', QUEUE_WORKER: 'false',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
	};
	let stop;
	let environment;
	/** Reopens the normal web role and selects the same provider account for the next worker. */
	async function restart(apiKey = key, url = provider.url) {
		if (stop) assert.equal((await stop()).code, 0);
		environment = { ...settings, OPENAI_BASE_URL: url, DB3_AI_BASE_URL: url, OPENAI_API_KEY: apiKey, DB3_AI_API_KEY: apiKey };
		stop = await start({ ...edition, args: role.web, ready: role.ready, env: environment });
	}
	/** Claims one persisted turn in a separate process with independent in-memory caches. */
	function work() {
		return exec(edition.command, [...role.worker, 'queue:work', '--once', '--queue', role.queue],
			{ cwd: edition.cwd, env: environment, timeout: 45_000, killSignal: 'SIGKILL' });
	}
	/** Registers a Notes user and returns their test session cookie. */
	async function login(email) {
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Notes attachment tester', email, password: 'fixture-attachment-password' },
		});
		return cookie;
	}
	/** Uploads an attachment over the same byte-stream route as the Notes UI. */
	async function upload(note, cookie, file, status = 201) {
		const response = await fetch(`${origin}/api/notes/${note}/attachments`, {
			method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': file.mimeType, 'X-Filename': file.name },
			body: file.contents ?? Buffer.from(file.bytes), signal: AbortSignal.timeout(12_000),
		});
		const data = await response.json();
		assert.equal(response.status, status, 'Upload ' + file.name + ': ' + JSON.stringify(data));
		return data.attachment?.id;
	}
	try {
		await restart();
		await use({ origin, restart, work, login, upload, alternateUrl: provider.alternateUrl });
		provider.verify();
	} catch (failure) {
		provider.verify();
		throw failure;
	} finally {
		try { await stop?.(); } finally { await provider.close(); }
	}
}

/** Tests exact upload bytes, two ways of changing the provider account and scoped row reads. */
async function documentTurns(context) {
	const turns = [documents.first, documents.queued, documents.queued, documents.rotated, documents.rotated, documents.removed];
	const scopes = ['original/first', 'original/first', 'original/first', 'original/rotated', 'alternate/rotated', 'alternate/rotated'];
	const uploads = [];
	let call = 0;
	let documentId, unattached;
	/** Handles each upload, tool request and model reply in the recorded document scenario. */
	async function provider(reply, { route, base, auth, type, raw }) {
		assert.ok(['Bearer ' + key, 'Bearer ' + rotatedKey].includes(auth));
		const scope = base + '/' + (auth === 'Bearer ' + key ? 'first' : 'rotated');
		const receipt = 'file-' + scope.replace('/', '-');
		if (route === 'files') {
			const form = await new Response(raw, { headers: { 'Content-Type': type } }).formData();
			assert.deepEqual([...form.keys()].sort(), ['file', 'purpose']);
			assert.equal(form.get('purpose'), 'user_data');
			const file = form.get('file');
			assert.equal(file.name, documents.file.name);
			assert.equal(file.type, documents.file.mimeType);
			assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(documents.file.contents));
			assert.ok(!uploads.includes(scope), 'A replaced process repeated a saved upload.');
			uploads.push(scope);
			reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				id: receipt, object: 'file', purpose: 'user_data', filename: file.name, created_at: 1, bytes: file.size,
			}));
			return;
		}
		const index = call++;
		assert.equal(scope, scopes[index]);
		const body = JSON.parse(raw);
		const input = body.input ?? body.messages;
		const wire = JSON.stringify(input);
		assert.ok(JSON.stringify(input.findLast(item => item.role === 'user')).includes(turns[index].message));
		if (index === 5) {
			assert.ok(wire.includes('can no longer be shown'));
			assert.ok(!wire.includes('file-original-') && !wire.includes('file-alternate-'));
		} else {
			assert.equal(route, 'responses');
			const parts = input.flatMap(item => Array.isArray(item.content) ? item.content : []);
			assert.deepEqual(parts.filter(item => item.type === 'input_file').map(item => item.file_id), [receipt]);
			assert.ok(!wire.includes('"file_data"'));
			if (withImages) {
				assert.equal(images(input).length, 1);
				assertImage(images(input)[0]);
				assert.ok(parts.findIndex(item => item.type === 'input_image') > parts.findIndex(item => item.type === 'input_file'));
			}
		}
		if (index === 2) {
			const results = Object.fromEntries(input.filter(item => item.type === 'function_call_output').map(item =>
				[item.call_id, JSON.parse(typeof item.output === 'string' ? item.output : item.output.text)]));
			assert.deepEqual(results, { attached: documents.rowRead.want, unattached: { error: 'No file with that id is attached to this conversation.' } });
		}
		const calls = index === 1 ? [['attached', documentId], ['unattached', unattached]].map(([id, file]) => ({
			type: 'function_call', id: 'fc_' + id, call_id: id, name: 'read_attached_rows',
			arguments: JSON.stringify({ ...documents.rowRead.input, file }),
		})) : undefined;
		if (calls) assert.ok(body.tools.some(tool => tool.name === 'read_attached_rows'));
		modelReply(reply, route, body.stream, index, turns[index].reply, calls);
	}
	await withAttachmentSession(context, provider, async ({ origin, restart, work, login, upload, alternateUrl }) => {
		const cookie = await login('document-owner@example.test');
		const stranger = await login('document-stranger@example.test');
		const { data: { note: { id } } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: documents.note });
		const { data: { note: { id: other } } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { ...documents.note, title: 'Unrelated note' },
		});
		const path = `/api/notes/${id}/conversation`;
		documentId = await upload(id, cookie, documents.file);
		unattached = await upload(id, cookie, documents.file);
		const foreign = await upload(other, cookie, documents.file);
		const opaque = await upload(id, cookie, { name: 'download.bin', mimeType: 'application/octet-stream', contents: 'Private download' });
		await upload(id, cookie, { ...documents.file, mimeType: 'application/pdf' }, 400);
		for (const [mediaId, status] of [[foreign, 404], [opaque, 400]]) {
			await request(origin, path, status, { method: 'POST', cookie, body: { message: documents.first.message, files: [mediaId] } });
		}
		assert.deepEqual([call, uploads.length], [0, 0]);
		const files = [documentId];
		if (withImages) files.push(await upload(id, cookie, documents.image));
		const first = (await request(origin, path, 200, { method: 'POST', cookie, body: { message: documents.first.message, files } })).data;
		assert.equal(first.text, documents.first.reply);
		const conversationId = first.conversationId;
		const saved = `${path}/${conversationId}`;
		const queued = (await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: 'document-restart', body: { message: documents.queued.message, conversationId },
		})).data;
		await restart();
		await work();
		assert.deepEqual((await request(origin, saved + '/runs/' + queued.requestId, 200, { cookie })).data,
			{ ...queued, status: 'completed', text: documents.queued.reply });
		assert.deepEqual(uploads, ['original/first']);
		/** Asks a deliberate follow-up in the retained conversation and checks its reply. */
		async function ask(turn) {
			const { data } = await request(origin, path, 200, { method: 'POST', cookie, body: { message: turn.message, conversationId } });
			assert.equal(data.text, turn.reply);
		}
		await restart(rotatedKey);
		await ask(documents.rotated);
		await restart(rotatedKey, alternateUrl);
		await ask(documents.rotated);
		await request(origin, `/api/notes/${id}/attachments/${documentId}`, 204, { method: 'DELETE', cookie });
		await ask(documents.removed);
		await request(origin, saved, 404, { cookie: stranger });
		const { data } = await request(origin, saved, 200, { cookie });
		assert.deepEqual(data.messages[0].files, files);
		assert.ok(!JSON.stringify(data).includes('file-original-') && !JSON.stringify(data).includes('file-alternate-'));
		assert.deepEqual(uploads, ['original/first', 'original/rotated', 'alternate/rotated']);
		assert.equal(call, turns.length);
	});
}

/** Tests queued images, steering during a tool call and a separately processed late image. */
async function imageTurns(context) {
	const fixture = conversations.steering;
	const prompts = [fixture.prompt, fixture.inline, fixture.late];
	const gates = Array.from({ length: 2 }, () => ({ started: Promise.withResolvers(), finish: Promise.withResolvers() }));
	let call = 0;
	let firstImage;
	/** Waits for live attachment changes before returning one tool call or answer. */
	async function provider(reply, { route, base, auth, raw }) {
		assert.equal(base, 'original');
		assert.equal(auth, 'Bearer ' + key);
		assert.ok(route === 'responses' || route === 'chat/completions');
		const index = call++;
		const body = JSON.parse(raw);
		const input = body.input ?? body.messages;
		const user = input.findLast(item => item.role === 'user');
		assert.ok(JSON.stringify(user).includes(prompts[index]));
		const [picture] = images([user]);
		assertImage(picture);
		if (index === 0) firstImage = picture;
		if (index === 1) {
			assert.equal(picture, firstImage);
			const output = input.findIndex(item => (item.type === 'function_call_output' || item.role === 'tool')
				&& JSON.stringify(item).includes(conversations.note.body));
			assert.ok(output >= 0 && input[output + 1] === user, 'The inline image follows the saved-note tool result.');
			assert.ok(!JSON.stringify(input).includes(fixture.late));
		}
		if (index === 2) {
			assert.notEqual(picture, firstImage);
			assert.ok(JSON.stringify(input).includes(fixture.answer));
		}
		if (gates[index]) {
			gates[index].started.resolve();
			await gates[index].finish.promise;
		}
		const calls = index === 0 ? [{ type: 'function_call', id: 'fc_note', call_id: 'call_note', name: 'read_saved_note', arguments: '{}' }] : undefined;
		modelReply(reply, route, body.stream, index, index === 1 ? fixture.answer : fixture.followupReply, calls);
	}
	await withAttachmentSession(context, provider, async ({ origin, restart, work, login, upload }) => {
		const cookie = await login('image-owner@example.test');
		const stranger = await login('image-stranger@example.test');
		const { data: { note: { id } } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: conversations.note });
		const { data: { note: { id: other } } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: conversations.otherNote });
		const png = await upload(id, cookie, fixture.image);
		const webp = await upload(id, cookie, fixture.lateImage);
		const foreign = await upload(other, cookie, fixture.image);
		const path = `/api/notes/${id}/conversation`;
		const queued = (await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: 'image-start', body: { message: fixture.prompt, files: [png] },
		})).data;
		const saved = `${path}/${queued.conversationId}`;
		await restart();
		const active = work();
		const earlyExit = active.then(({ stdout, stderr }) => {
			throw new Error(`The worker exited before image stage ${call + 1}. ${(stdout + stderr).trim().slice(-1500)}`);
		});
		/** Posts guidance with the same owner, note and idempotency contract as the conversation. */
		async function steer(status, idempotencyKey, message, files, actor = cookie) {
			return (await request(origin, saved + '/steer', status, {
				method: 'POST', cookie: actor, idempotencyKey, body: { message, files },
			})).data;
		}
		try {
			await bounded(Promise.race([gates[0].started.promise, earlyExit]), 12_000, 'The worker did not send the queued image.');
			await steer(404, 'stranger', fixture.inline, [png], stranger);
			await steer(404, 'other-note', fixture.inline, [foreign]);
			await steer(400, 'null-files', fixture.inline, null);
			const confirmed = { accepted: true, requestId: queued.requestId };
			assert.deepEqual(await steer(200, 'inline-image', fixture.inline, [png]), confirmed);
			assert.deepEqual(await steer(200, 'inline-image', fixture.late, [webp]), confirmed);
			gates[0].finish.resolve();
			await bounded(Promise.race([gates[1].started.promise, earlyExit]), 12_000, 'The provider did not receive the inline image.');
			assert.deepEqual(await steer(200, 'late-image', fixture.late, [webp]), confirmed);
			assert.deepEqual(await steer(200, 'late-image', fixture.late, [png]), confirmed);
		} finally {
			for (const gate of gates) gate.finish.resolve();
			await active;
		}
		assert.deepEqual((await request(origin, saved + '/runs/' + queued.requestId, 200, { cookie })).data,
			{ ...queued, status: 'completed', text: fixture.answer });
		await work();
		const { data } = await request(origin, saved, 200, { cookie });
		assert.deepEqual(data.messages.map(({ role, text, files }) => ({ role, text, ...(files?.length ? { files } : {}) })), [
			{ role: 'user', text: fixture.prompt, files: [png] },
			{ role: 'user', text: fixture.inline, files: [png] },
			{ role: 'assistant', text: fixture.answer },
			{ role: 'user', text: fixture.late, files: [webp] },
			{ role: 'assistant', text: fixture.followupReply },
		]);
		assert.equal(call, 3);
	});
}

/** Reads saved TSV and Excel pages through the real tool and checks who may queue the read. */
async function workbookTurns(context) {
	const fixture = JSON.parse(await readFile(new URL('fixtures/spreadsheet-rows-v1.json', import.meta.url), 'utf8'));
	const files = [
		{ ...fixture.files.tsv, name: 'contacts.tsv', receipt: 'file-fixture-tsv', contents: fixture.files.tsv.text },
		{ ...fixture.files.xlsx, name: 'rows.xlsx', receipt: 'file-fixture-xlsx', bytes: await readFile(new URL(fixture.files.xlsx.path, import.meta.url)) },
		{ ...fixture.files.values, name: 'quarter.xlsx', receipt: 'file-fixture-values', bytes: await readFile(new URL(fixture.files.values.path, import.meta.url)) },
	];
	const pages = [
		['tsv', 0, fixture.cases.find(page => page.file === 'tsv')],
		['last-page', 1, fixture.cases.find(page => page.file === 'xlsx' && page.from === 2999)],
		['named-sheet', 1, fixture.cases.find(page => page.file === 'xlsx' && page.sheet === 'Costs')],
		['stored-values', 2, fixture.cases.find(page => page.file === 'values' && page.from === undefined)],
	];
	assert.ok(pages.every(([, , page]) => page?.want));
	const prompt = 'Read the attached TSV and the next pages of the Excel workbook.';
	const answer = 'The saved spreadsheet pages are ready.';
	const uploads = new Set();
	let ids, call = 0;
	/** Verifies uploaded files and compares the tool result with the portable spreadsheet pages. */
	async function provider(reply, { route, base, auth, type, raw }) {
		assert.equal(auth, 'Bearer ' + key);
		assert.equal(base, 'original');
		if (route === 'files') {
			const form = await new Response(raw, { headers: { 'Content-Type': type } }).formData();
			assert.equal(form.get('purpose'), 'user_data');
			const file = form.get('file');
			const expected = files.find(item => item.name === file.name);
			assert.ok(expected && !uploads.has(file.name));
			assert.equal(file.type, expected.mimeType);
			assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(expected.contents ?? expected.bytes));
			uploads.add(file.name);
			reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				id: expected.receipt, object: 'file', purpose: 'user_data', filename: file.name, created_at: 1, bytes: file.size,
			}));
			return;
		}
		assert.equal(route, 'responses');
		const index = call++;
		assert.ok(index < 2, 'Unexpected extra spreadsheet tool round.');
		const body = JSON.parse(raw);
		const user = body.input.findLast(item => item.role === 'user');
		assert.ok(JSON.stringify(user).includes(prompt));
		assert.deepEqual(user.content.filter(part => part.type === 'input_file').map(part => part.file_id), files.map(file => file.receipt));
		if (index === 0) {
			assert.ok(body.tools.some(tool => tool.name === 'read_attached_rows'));
			const calls = pages.map(([id, file, { from, count, sheet }]) => ({
				type: 'function_call', id: 'fc_' + id, call_id: id, name: 'read_attached_rows',
				arguments: JSON.stringify({ file: ids[file], sheet: sheet ?? null, from: from ?? 1, count }),
			}));
			modelReply(reply, route, body.stream, index, undefined, calls);
			return;
		}
		const output = Object.fromEntries(body.input.filter(item => item.type === 'function_call_output').map(item =>
			[item.call_id, JSON.parse(typeof item.output === 'string' ? item.output : item.output.text)]));
		const expected = Object.fromEntries(pages.map(([id, file, { want }]) => [id, {
			file: files[file].name, ...(want.sheets.length ? { sheet: want.sheet, sheets: want.sheets } : {}),
			rows: want.rows.map(row => [row.row, ...row.cells]), more: want.more,
		}]));
		assert.deepEqual(output, expected);
		modelReply(reply, route, body.stream, index, answer);
	}
	await withAttachmentSession(context, provider, async ({ origin, restart, work, login, upload }) => {
		const cookie = await login('spreadsheet-owner@example.test');
		const other = await login('spreadsheet-other@example.test');
		const { data: { note: { id } } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: documents.note });
		const { data: { note: { id: otherNote } } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie: other, body: { ...documents.note, title: 'Other spreadsheet review' },
		});
		ids = [];
		for (const file of files) ids.push(await upload(id, cookie, file));
		await request(origin, `/api/notes/${otherNote}/conversation/queue`, 404, {
			method: 'POST', cookie: other, idempotencyKey: 'other-spreadsheet', body: { message: prompt, files: [ids[2]] },
		});
		assert.deepEqual([call, uploads.size], [0, 0]);
		const path = `/api/notes/${id}/conversation`;
		const { data: queued } = await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: 'spreadsheet-pages', body: { message: prompt, files: ids },
		});
		await restart();
		await work();
		const { data } = await request(origin, `${path}/${queued.conversationId}/runs/${queued.requestId}`, 200, { cookie });
		assert.deepEqual(data, { ...queued, status: 'completed', text: answer });
		assert.deepEqual([...uploads].sort(), files.map(file => file.name).sort());
		assert.equal(call, 2);
	});
}

const caseId = withWorkbooks ? 'ai.spreadsheet-inputs.v1' : withImages ? 'ai.image-inputs.v1' : 'ai.document-receipts.v1';
// Select fixture storage before the migration opens the application configuration.
Object.assign(process.env, {
	DB3_STORAGE_DISKS: '', DB3_NOTES_DISK: 'local', DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_IMAGE_CACHE_DISK: '',
});
await withNotes(go, rust, context => verifyCompatibilityCase(caseId, context.edition.name, async () => {
	if (withWorkbooks) {
		await workbookTurns(context);
		console.log(context.edition.name + ' Notes read private TSV and Excel pages with persisted cell values after restart.');
		return;
	}
	await documentTurns(context);
	if (withImages) await imageTurns(context);
	console.log(context.edition.name + ' Notes checked document and row access' + (withImages ? ', mixed parts and steered images.' : '.'));
}), { rustFeatures: withWorkbooks ? ['spreadsheet-xlsx'] : withImages ? ['image-processing'] : [] });
