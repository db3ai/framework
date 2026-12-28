import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { createConnection } from 'mysql2/promise';
import { parseViewLink } from '@db3.ai/app/views';
import { availablePort, bounded, notesAiRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { createNotesSocket } from './notes-conversation-viewer.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const imageOnly = options[0] === '--hosted-image';
const lifecycleOnly = options[0] === '--queued-lifecycle';
const caseId = new Map([
	['', 'ai.workspace-file-agent.v1'],
	['--hosted-image', 'ai.hosted-image.v1'],
	['--queued-lifecycle', 'ai.queued-lifecycle.v1'],
]).get(options[0] ?? '');
assert.ok(goCheckout && rustCheckout && options.length <= 1 && caseId,
	'Supply Go and Rust checkouts, optionally with --hosted-image or --queued-lifecycle.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-workspace-agent-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { png: tinyPNG } = JSON.parse(await readFile(new URL('fixtures/notes-generation-v1.json', import.meta.url), 'utf8'));
const png = framedPNG(tinyPNG);
const root = await mkdtemp(resolve(tmpdir(), 'db3-workspace-agent-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const text1 = '\uFEFF' + fixture.first.fill.repeat(fixture.first.repeat - 3) + fixture.first.tail;
const expectedFirstRead = text1.slice(1);
const expectedSecondRead = fixture.second.fill.repeat(fixture.second.repeat);
const text2 = expectedSecondRead + fixture.second.tail;
const filePath = '/' + fixture.file;
const listeners = [];
const sessions = new Map();
const invoke = promisify(execFile);
let sql;

/** Builds a valid PNG with a Responses frame larger than the ordinary text frame budget. */
function framedPNG(encoded) {
	const image = Buffer.from(encoded, 'base64');
	const chunk = Buffer.alloc(256 * 1024 + 12, 0x61);
	chunk.writeUInt32BE(chunk.length - 12);
	chunk.write('tEXt', 4);
	chunk.write('Fixture\0', 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return Buffer.concat([image.subarray(0, -12), chunk, image.subarray(-12)]).toString('base64');
}

/** Opens a test-owned provider endpoint and records it for server and connection cleanup. */
async function listen(server) {
	listeners.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Handles a real provider request and checks the previous tool result on the wire. */
async function provider(incoming, reply) {
	const [, edition, version, ...parts] = incoming.url.split('/');
	const session = sessions.get(edition);
	try {
		assert.ok(session && version === 'v1' && incoming.method === 'POST');
		assert.equal(incoming.headers.authorization, 'Bearer workspace-file-fixture-only');
		let size = 0;
		const chunks = [];
		for await (const chunk of incoming) {
			size += chunk.length;
			assert.ok(size < (session.name === 'maximum' ? 4_000_000 : 2_000_000), 'Provider fixture input size.');
			chunks.push(chunk);
		}
		const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		const endpoint = parts.join('/');
		const chat = endpoint === 'chat/completions';
		assert.ok(chat || endpoint === 'responses');
		assert.equal(request.model, fixture.model);
		if (session.image) {
			assert.equal(endpoint, 'responses');
			assert.equal(request.max_tool_calls, 1);
			const generated = request.tools.filter(tool => tool.type === 'image_generation');
			assert.deepEqual(generated, [{ type: 'image_generation', output_format: 'png', quality: 'low', size: '1024x1024' }]);
			const index = session.index++;
			if (index === 0) complete(reply, request, false, session, index);
			else {
				assert.equal(index, 1, 'An accepted image must not generate another image during continuation.');
				const image = request.input.find(item => item.type === 'image_generation_call' && item.id === 'ig_' + session.name);
				assert.ok(image, 'The original hosted image identity must be carried by the interrupted turn.');
				if (session.image === 'mixed') {
					assert.ok(image.result === png, 'A replacement worker must reopen the original image bytes.');
					const output = request.input.find(item => item.type === 'function_call_output' && item.call_id === callID(session, 0));
					assert.ok(output, 'The replacement worker must restore the local tool result.');
					session.steps[0].check(typeof output.output === 'string' ? JSON.parse(output.output) : output.output);
				} else {
					assert.equal(session.image, 'standalone');
				}
				complete(reply, request, false, { ...session, image: undefined }, index);
			}
			return;
		}
		assert.deepEqual(request.tools.map(tool => chat ? tool.function.name : tool.name).sort(),
			['file_delete', 'file_list', 'file_read', 'file_write']);
		const instructions = chat ? request.messages.find(message => message.role === 'system')?.content : request.instructions;
		assert.match(instructions, /this Notes workspace/);
		if (session.existingLink) assert.ok(instructions.includes(session.existingLink), 'Instructions list the existing scoped file.');
		assert.ok(!instructions.includes(fixture.foreign.content));
		const index = session.index++;
		assert.ok(index <= session.steps.length, 'Unexpected provider request.');
		if (index === 0) await session.onFirst?.();
		await session.onInput?.(request, index);
		if (session.refuse) {
			reply.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'The model context window is exceeded.' },
			}));
			return;
		}
		if (index > 0) {
			const id = callID(session, index - 1);
			const output = (chat ? request.messages : request.input).find(item =>
				chat ? item.role === 'tool' && item.tool_call_id === id : item.type === 'function_call_output' && item.call_id === id);
			assert.ok(output, `Missing result for ${session.steps[index - 1].name}.`);
			const payload = chat ? output.content : output.output;
			session.steps[index - 1].check(typeof payload === 'string' ? JSON.parse(payload) : payload);
		}
		complete(reply, request, chat, session, index);
	} catch (failure) {
		if (session) session.failure = failure;
		reply.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Workspace fixture rejected the request.' } }));
	}
}

/** Addresses a unique tool call within the fixture's retained conversation. */
function callID(session, index) {
	return `file_${session.name}_${index}`;
}

/** Sends the adapter's normal Chat or Responses result with synthetic usage and function arguments. */
function complete(reply, request, chat, session, index) {
	const step = session.steps[index];
	const args = step ? JSON.stringify(step.input()) : undefined;
	const id = `resp_${session.name}_${index}`;
	const message = step
		? { role: 'assistant', content: null, tool_calls: [{ id: callID(session, index), type: 'function', function: { name: step.name, arguments: args } }] }
		: { role: 'assistant', content: session.answer() };
	if (chat) {
		if (request.stream) {
			const delta = step ? { role: 'assistant', tool_calls: [{ ...message.tool_calls[0], index: 0 }] } : message;
			const chunk = { id, model: request.model, choices: [{ index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }],
				usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 } };
			reply.writeHead(200, { 'Content-Type': 'text/event-stream' })
				.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
			return;
		}
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			id, model: request.model, choices: [{ index: 0, message, finish_reason: step ? 'tool_calls' : 'stop' }],
			usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
		}));
		return;
	}
	const item = step
		? { type: 'function_call', id: 'item_' + id, call_id: callID(session, index), name: step.name, arguments: args, status: 'completed' }
		: { type: 'message', id: 'item_' + id, role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text: message.content, annotations: [] }] };
	const output = session.image ? [
		{ type: 'image_generation_call', id: 'ig_' + session.name, status: 'completed', output_format: 'png',
			result: session.image === 'invalid' ? Buffer.from('invalid raster').toString('base64') : png },
		...(session.image === 'standalone' ? [] : [item]),
	] : [item];
	const response = { id, object: 'response', created_at: 1, model: request.model, status: 'completed', output,
		usage: { input_tokens: 60, output_tokens: 10, total_tokens: 70 } };
	if (!request.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
		...output.flatMap((current, output_index) => [
			{ type: 'response.output_item.added', output_index, item: current },
			{ type: 'response.output_item.done', output_index, item: current },
		]),
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Registers a disposable actor and an owned Notes workspace through its public routes. */
async function workspace(origin, name, cookie) {
	if (!cookie) {
		({ cookie } = await request(origin, '/api/register', 201, { method: 'POST',
			body: { name, email: `${name}@example.test`, password: 'workspace-fixture-password' } }));
	}
	const { data } = await request(origin, '/api/note-workspaces', 201, { method: 'POST', cookie, body: { name } });
	return { cookie, path: '/api/note-workspaces/' + data.workspace.id };
}

/** Proves per-version attribution using the original framework storage fields. */
async function provenance(edition, schema, version, admitted) {
	const table = { TypeScript: 'media_files', Rust: 'db3_media_files', Go: 'db3_go_media_item_versions' }[edition];
	const columns = edition === 'Go' ? 'writer_conversation AS conversation,writer_run AS run'
		: edition === 'Rust' ? "JSON_VALUE(meta,'$.conversation') AS conversation,JSON_VALUE(meta,'$.run') AS run"
			: "JSON_VALUE(meta_json,'$.conversation') AS conversation,JSON_VALUE(meta_json,'$.run') AS run";
	const id = edition === 'Go' ? 'file_id' : 'id';
	const [rows] = await sql.query(`SELECT ${columns} FROM ${schema}.${table} WHERE ${id}=?`, [version]);
	assert.deepEqual(rows, [{ conversation: admitted.conversationId, run: admitted.requestId }]);
}

/** Gets bytes through the portably encoded file reference and the workspace's current authorization. */
async function download(origin, owner, link, version) {
	const { id } = parseViewLink(link);
	const url = origin + owner.path + '/files/' + id + (version ? '?version=' + version : '');
	const response = await fetch(url, { headers: { Cookie: owner.cookie }, signal: AbortSignal.timeout(10_000) });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-disposition'), 'attachment');
	return Buffer.from(await response.arrayBuffer()).toString('utf8');
}

/** Proves the workspace conversation channel checks the exact saved actor. */
async function verifyChannel(origin, owner, stranger, conversation) {
	const allowed = createNotesSocket(origin, owner.cookie, conversation, 'status');
	const refused = createNotesSocket(origin, stranger.cookie, conversation, 'status');
	try {
		allowed.connect();
		refused.connect();
		await Promise.all([
			bounded(allowed.subscribed, 8_000, 'workspace owner channel admission'),
			bounded(refused.denied, 8_000, 'foreign actor channel denial'),
		]);
	} finally {
		await Promise.all([allowed.close(), refused.close()]);
	}
}

/** Confirms the larger agent text budget has not changed the attachment endpoint limit. */
async function verifyAttachmentLimit(origin, owner) {
	const { data: { note } } = await request(origin, '/api/notes', 201, {
		method: 'POST', cookie: owner.cookie, body: { title: 'Upload limit', body: 'Disposable note for attachment admission.' },
	});
	const response = await fetch(origin + '/api/notes/' + note.id + '/attachments', {
		method: 'POST', headers: { Origin: origin, Cookie: owner.cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': 'sample.txt' },
		body: Buffer.alloc(1_048_577), signal: AbortSignal.timeout(10_000),
	});
	await response.arrayBuffer();
	assert.equal(response.status, 413);
}

/** Admits a file agent run through the owned workspace and returns its API receipt URL. */
async function submitFileAgent(origin, owner, prompt, key) {
	const { data: admitted } = await request(origin, owner.path + '/file-assistant/queue', 202, {
		method: 'POST', cookie: owner.cookie, body: { message: prompt }, idempotencyKey: key,
	});
	const receipt = owner.path + `/file-assistant/${admitted.conversationId}/runs/${admitted.requestId}`;
	return { admitted, receipt };
}

/** Performs a regular authenticated web edit while a separate worker owns its AI turn. */
async function writeWorkspaceFile(origin, owner, path, content) {
	const response = await fetch(origin + owner.path + '/files', {
		method: 'POST', headers: { Origin: origin, Cookie: owner.cookie, 'Content-Type': 'application/json' },
		body: JSON.stringify({ path, content }), signal: AbortSignal.timeout(10_000),
	});
	const data = await response.json();
	assert.ok(response.status === 200 || response.status === 201, data.message);
	assert.equal(data.created, response.status === 201);
	return data;
}

/** Counts committed versions of the exact browser item in the disposable schema. */
async function versionsOf(edition, schema, item) {
	const table = { TypeScript: 'media_files', Go: 'db3_go_media_item_versions', Rust: 'db3_media_item_versions' }[edition];
	const [rows] = await sql.query(`SELECT COUNT(*) AS revisions FROM ${schema}.${table} WHERE item_id=?`, [item]);
	return Number(rows[0].revisions);
}

/** Locates the private fixture object so the test can interrupt the local disk's removal. */
async function storedObject(edition, schema, disk, version) {
	const table = { TypeScript: 'media_files', Go: 'db3_go_media_files', Rust: 'db3_media_files' }[edition];
	const path = edition === 'Go' ? "CONCAT('media/',library_id,'/',id)" : 'path';
	const [rows] = await sql.query(`SELECT ${path} AS path FROM ${schema}.${table} WHERE id=?`, [version]);
	assert.equal(rows.length, 1);
	const object = resolve(disk, rows[0].path);
	assert.ok(object.startsWith(disk + '/') && object.split('/').includes(version));
	return object;
}

/** Verifies a failed disk cleanup is private and a worker can reuse the path before cleanup is retried. */
async function verifyRetirement(edition, schema, origin, owner, sibling, env) {
	const scenario = fixture.retirement;
	const { file: first } = await writeWorkspaceFile(origin, owner, scenario.path, scenario.first);
	const { file: latest } = await writeWorkspaceFile(origin, owner, scenario.path, scenario.latest);
	assert.equal(first.id, latest.id);
	const oldMember = owner.path + '/files/' + first.id;
	const object = await storedObject(edition.name, schema, env.DB3_NOTES_FILES, first.version);
	const backup = object + '.fixture-backup';
	assert.equal(await readFile(object, 'utf8'), scenario.first);
	const { receipt } = await submitFileAgent(origin, owner, scenario.prompt, 'retirement-path-reuse');
	await rename(object, backup);
	let replacement;
	try {
		await mkdir(object);
		await writeFile(resolve(object, 'retain-until-retry'), 'fixture');
		const session = { name: 'retirement', index: 0, existingLink: first.link, steps: [{
			name: 'file_write', input: () => ({ path: scenario.path, content: scenario.replacement }),
			check: value => { replacement = value; },
		}], answer: () => 'Wrote the replacement under its own link.',
		/** Runs the delete from the web process while the replacement worker is at the provider. */
		async onFirst() {
			await request(origin, oldMember, 500, { method: 'DELETE', cookie: owner.cookie });
			await request(origin, oldMember, 404, { cookie: owner.cookie });
			await request(origin, oldMember + '?version=' + first.version, 404, { cookie: owner.cookie });
			await request(origin, oldMember + '?version=' + latest.version, 404, { cookie: owner.cookie });
			const { data } = await request(origin, owner.path + '/files', 200, { cookie: owner.cookie });
			assert.ok(data.files.every(file => file.path !== first.path));
			await request(origin, sibling.path + '/files/' + first.id, 404, { method: 'DELETE', cookie: sibling.cookie });
			session.existingLink = undefined;
		} };
		sessions.set(edition.name, session);
		await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
		assert.ifError(session.failure);
		assert.equal(session.index, 2);
		assert.equal((await request(origin, receipt, 200, { cookie: owner.cookie })).data.status, 'completed');
		assert.equal(replacement.created, true);
		assert.notEqual(replacement.link, first.link);
		assert.equal(await download(origin, owner, replacement.link, replacement.version), scenario.replacement);
	} finally {
		await rm(object, { recursive: true, force: true });
		await rename(backup, object);
	}
	await request(origin, oldMember, 204, { method: 'DELETE', cookie: owner.cookie });
	assert.equal(await versionsOf(edition.name, schema, first.id), 0);
	await assert.rejects(access(object), { code: 'ENOENT' });
	await request(origin, oldMember, 404, { method: 'DELETE', cookie: owner.cookie });
	assert.equal(await download(origin, owner, replacement.link), scenario.replacement);
}

/** Overlaps staging from two processes so a path lookup outside the publication lock can race. */
async function verifyCompetingWrites(edition, schema, origin, owner, env) {
	const { path, prompt, agent, web } = fixture.concurrent;
	const { admitted, receipt } = await submitFileAgent(origin, owner, prompt, 'competing-write');
	const filesTable = { TypeScript: 'media_files', Go: 'db3_go_media_files', Rust: 'db3_media_files' }[edition.name];
	const trigger = schema + '.competing_file_stage';
	await sql.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${schema}.${filesTable}
		FOR EACH ROW BEGIN IF NEW.name='concurrent.md' THEN DO SLEEP(1); END IF; END`);
	let worker;
	let manual;
	try {
		const started = Promise.withResolvers();
		let agentResult;
		const session = { name: 'competing', index: 0, steps: [{
			name: 'file_write', input: () => ({ path, content: agent }), check: value => { agentResult = value; },
		}], answer: () => 'Saved the competing draft.',
		/** Enters the web write while the actual provider request is still active. */
		onFirst() {
			manual = writeWorkspaceFile(origin, owner, path, web);
			void manual.catch(() => {});
			started.resolve();
		} };
		sessions.set(edition.name, session);
		worker = invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
		void worker.catch(() => {});
		await bounded(started.promise, 12_000, 'competing provider call');
		const [webResult] = await Promise.all([manual, worker]);
		assert.ifError(session.failure);
		assert.equal(session.index, 2);
		assert.equal((await request(origin, receipt, 200, { cookie: owner.cookie })).data.status, 'completed');
		assert.equal(agentResult.link, webResult.file.link);
		assert.notEqual(agentResult.version, webResult.file.version);
		assert.equal(Number(agentResult.created) + Number(webResult.created), 1);
		assert.equal(await versionsOf(edition.name, schema, webResult.file.id), 2);
		assert.equal(await download(origin, owner, agentResult.link, agentResult.version), agent);
		assert.equal(await download(origin, owner, webResult.file.link, webResult.file.version), web);
		await provenance(edition.name, schema, agentResult.version, admitted);
	} finally {
		await Promise.allSettled([worker, manual]);
		await sql.query('DROP TRIGGER ' + trigger);
	}
}

/** Rejects only the output checkpoint of the admitted file call, after its file commit. */
async function rejectToolCheckpoint(edition, schema, root) {
	const checkpoint = {
		TypeScript: ['ai_messages', "NEW.ai_request_id=? AND NEW.tool_name='file_write' AND NEW.tool_state='success'"],
		Go: ['db3_go_ai_messages', "NEW.request_id=? AND JSON_VALUE(NEW.item,'$.Role')='tool'"],
		Rust: ['db3_ai_run_items', "NEW.run_id=? AND JSON_VALUE(NEW.item,'$.kind')='tool_result'"],
	}[edition];
	const trigger = schema + '.missing_file_checkpoint';
	await sql.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${schema}.${checkpoint[0]}
		FOR EACH ROW BEGIN IF ${checkpoint[1]} THEN
		DO SLEEP(0.15);
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Fixture refused the saved file result';
		END IF; END`, [root]);
	return trigger;
}

/** Makes the test-owned retry due so a new worker can take it without waiting on backoff. */
async function makeRetryDue(edition, schema, job) {
	const update = {
		TypeScript: 'jobs SET available_at=0 WHERE id=? AND reserved_at IS NULL',
		Go: "db3_go_jobs SET available_at=UTC_TIMESTAMP(6) WHERE id=? AND state='queued'",
		Rust: "db3_queue_jobs SET available_at_ms=0 WHERE id=? AND status='pending'",
	}[edition];
	const [result] = await sql.query(`UPDATE ${schema}.${update}`, [job]);
	assert.equal(result.affectedRows, 1, 'The original job must remain available for retry.');
}

/** Reads only the host-owned activity files for the specified queued turn. */
async function activityAttempts(directory, requestId) {
	const files = (await readdir(directory)).filter(name => name.startsWith(requestId + '-') && name.endsWith('.jsonl'));
	const attempts = await Promise.all(files.map(async name => (await readFile(resolve(directory, name), 'utf8'))
		.trim().split('\n').map(line => JSON.parse(line))));
	return attempts.sort((left, right) => left[0].attempt - right[0].attempt);
}

/** Verifies the same claimed resource, progress, steering and completion boundaries as a Studio turn. */
async function verifyQueuedLifecycle(edition, schema, origin, owner, stranger, env) {
	const directory = env.DB3_NOTES_AGENT_ACTIVITY_DIR;
	const workspaceId = owner.path.split('/').at(-1);
	/** Runs a single ordinary delivery and includes the simulated provider's assertions. */
	async function work(session) {
		sessions.set(edition.name, session);
		try {
			return await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 45_000, killSignal: 'SIGKILL' });
		} finally {
			assert.ifError(session.failure);
		}
	}
	/** Reads the public saved receipt for this authorized actor. */
	const saved = path => request(origin, path, 200, { cookie: owner.cookie }).then(result => result.data);
	const first = await submitFileAgent(origin, owner, 'Write a short review for the workspace owner.', 'activity-success');
	const steer = owner.path + `/file-assistant/${first.admitted.conversationId}/steer`;
	const message = 'Keep the final handoff short.';
	const key = 'review-guidance';
	const draft = 'Ready for the workspace owner to review.';
	let file;
	const success = {
		name: 'lifecycle', index: 0,
		steps: [{
			name: 'file_write',
			input: () => ({ path: fixture.file, content: draft }),
			check: value => {
				assert.equal(value.path, filePath);
				assert.equal(value.created, true);
				file = value;
			},
		}],
		answer: () => 'The review was saved.',
		/** Sends guidance while the separately hosted worker owns the turn. */
		async onFirst() {
			assert.deepEqual(await activityAttempts(directory, first.admitted.requestId), [[{
				event: 'attempt.opened', requestId: first.admitted.requestId, workspaceId, attempt: 1, providerFinalized: false,
			}]]);
			await request(origin, steer, 404, { method: 'POST', cookie: stranger.cookie, body: { message }, idempotencyKey: key });
			for (const input of [message, 'Discard this duplicate.']) {
				const { data } = await request(origin, steer, 200, { method: 'POST', cookie: owner.cookie, body: { message: input }, idempotencyKey: key });
				assert.deepEqual(data, { accepted: true, requestId: first.admitted.requestId });
			}
		},
		/** Checks that the committed message arrives before the model's next turn. */
		async onInput(payload, index) {
			if (index !== 1) return;
			const input = JSON.stringify(payload.input ?? payload.messages);
			assert.equal(input.split(message).length, 2);
			assert.ok(!input.includes('Discard this duplicate.'));
			const [[, ...events]] = await activityAttempts(directory, first.admitted.requestId);
			assert.deepEqual(events.filter(row => row.event === 'steering.delivered'), [{ event: 'steering.delivered', keys: [key] }]);
		},
	};
	await work(success);
	assert.equal(success.index, 2);
	assert.equal((await saved(first.receipt)).status, 'completed');
	assert.equal(await download(origin, owner, file.link, file.version), draft);
	await provenance(edition.name, schema, file.version, first.admitted);
	const [completed] = await activityAttempts(directory, first.admitted.requestId);
	const names = completed.map(row => row.event);
	assert.equal(names.at(-1), 'attempt.closed');
	assert.deepEqual(completed.filter(row => row.event.startsWith('tool.')), [
		{ event: 'tool.calling', tool: 'file_write', itemId: callID(success, 0) },
		{ event: 'tool.success', tool: 'file_write', itemId: callID(success, 0) },
	]);
	for (const event of ['workspace.checked', 'message.completed', 'run.completed', 'steering.delivered']) {
		assert.equal(names.filter(name => name === event).length, 1, event);
	}
	assert.ok(names.indexOf('workspace.checked') < names.indexOf('run.completed'));
	assert.ok(names.indexOf('message.completed') < names.indexOf('run.completed'));
	assert.ok(completed.find(row => row.event === 'run.completed').providerRequests > 0);

	const retry = await submitFileAgent(origin, owner, 'Check the workspace after completing the handoff.', 'activity-retry');
	const [[{ owner: originalOwner }]] = await sql.query(`SELECT owner FROM ${schema}.notes_workspaces WHERE id=?`, [workspaceId]);
	const [[{ owner: temporaryOwner }]] = await sql.query(`SELECT owner FROM ${schema}.notes_workspaces WHERE id=?`, [stranger.path.split('/').at(-1)]);
	/** Changes only the disposable workspace owner during the simulated provider call. */
	const assignOwner = actor => sql.query(`UPDATE ${schema}.notes_workspaces SET owner=? WHERE id=?`, [actor, workspaceId]);
	const interrupted = {
		name: 'lifecycle_retry', index: 0, steps: [], answer: () => 'The handoff is ready.',
		onFirst: () => assignOwner(temporaryOwner),
	};
	try {
		await work(interrupted);
	} finally {
		await assignOwner(originalOwner);
	}
	assert.equal(interrupted.index, 1);
	const [released] = await activityAttempts(directory, retry.admitted.requestId);
	assert.equal(released[0].providerFinalized, false);
	assert.equal(released.at(-1).event, 'attempt.closed');
	assert.ok(!released.some(row => row.event === 'workspace.checked'));
	await makeRetryDue(edition.name, schema, retry.admitted.jobId);
	await work(interrupted);
	assert.equal(interrupted.index, 1, 'The replacement must reuse the saved provider output.');
	const attempts = await activityAttempts(directory, retry.admitted.requestId);
	assert.equal(attempts.length, 2);
	assert.equal(attempts[1][0].providerFinalized, true);
	assert.equal(attempts[1][0].attempt, 2);
	assert.deepEqual(attempts[1].slice(-2).map(row => row.event), ['run.completed', 'attempt.closed']);
	assert.equal((await saved(retry.receipt)).status, 'completed');

	const refused = await submitFileAgent(origin, owner, 'Check that terminal failure releases the workspace.', 'activity-failed');
	await work({ name: 'lifecycle_failed', index: 0, steps: [], refuse: true });
	assert.equal((await saved(refused.receipt)).status, 'failed');
	const [failed] = await activityAttempts(directory, refused.admitted.requestId);
	assert.deepEqual(failed.slice(-2), [{ event: 'run.error', code: 'context_length_exceeded' }, { event: 'attempt.closed' }]);
	console.log(edition.name + ' held a private workspace activity file through real tools, committed steering, failed completion, retry and terminal cleanup.');
}

/** Reconstructs an acknowledged file write when the first worker failed to publish its tool result. */
async function verifyRecoveredWrite(edition, schema, origin, owner, env) {
	const { path, prompt, draft, replacement } = fixture.interruption;
	const { admitted, receipt } = await submitFileAgent(origin, owner, prompt, 'recover-write');
	let original;
	const session = { name: 'recover', index: 0, steps: [{
		name: 'file_write', input: () => ({ path, content: draft }), check: value => {
			assert.deepEqual(value, { path: '/' + path, link: original.link, version: original.version, created: true });
		},
	}], answer: () => 'Recovered the original write.' };
	sessions.set(edition.name, session);
	const trigger = await rejectToolCheckpoint(edition.name, schema, admitted.requestId);
	let attempt;
	try {
		attempt = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
	} finally {
		await sql.query('DROP TRIGGER ' + trigger);
	}
	assert.ifError(session.failure);
	assert.equal(session.index, 1, attempt.stdout + attempt.stderr);
	const { data: { files } } = await request(origin, owner.path + '/files', 200, { cookie: owner.cookie });
	original = files.find(file => file.path === '/' + path);
	assert.ok(original, 'The file commit must precede the injected tool checkpoint failure.');
	await provenance(edition.name, schema, original.version, admitted);
	assert.equal(await versionsOf(edition.name, schema, original.id), 1);
	const newer = await writeWorkspaceFile(origin, owner, path, replacement);
	assert.equal(newer.file.link, original.link);
	assert.notEqual(newer.file.version, original.version);
	await makeRetryDue(edition.name, schema, admitted.jobId);
	const retried = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
	assert.ifError(session.failure);
	assert.equal(session.index, 2, retried.stdout + retried.stderr);
	assert.equal((await request(origin, receipt, 200, { cookie: owner.cookie })).data.status, 'completed');
	assert.equal(await versionsOf(edition.name, schema, original.id), 2);
	assert.equal(await download(origin, owner, original.link), replacement);
	assert.equal(await download(origin, owner, original.link, original.version), draft);
}

/** Verifies one attributed image revision and a terminal refusal for malformed provider output. */
async function verifyHostedImage(edition, schema, origin, owner, stranger, env) {
	const images = { ...env, DB3_NOTES_WORKSPACE_IMAGE_TOOL: '1' };
	let stop;
	try {
		stop = await start({ ...edition, env: images });
		/** Claims the ordinary workspace queue and inspects the saved terminal run. */
		async function generate(name, image) {
			const prompt = 'Create a workspace illustration with the hosted image tool.';
			const session = { name, image, steps: [], answer: () => 'The workspace illustration is ready.', index: 0 };
			sessions.set(edition.name, session);
			const queued = await submitFileAgent(origin, owner, prompt, name);
			const worker = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env: images, timeout: 30_000, killSignal: 'SIGKILL' });
			assert.ifError(session.failure);
			assert.ok(session.index === 1 || (image === 'standalone' && session.index === 2));
			const { data: run } = await request(origin, queued.receipt, 200, { cookie: owner.cookie });
			assert.equal(run.status, image === 'invalid' ? 'failed' : 'completed', worker.stdout + worker.stderr);
			return { ...queued, prompt };
		}
		const accepted = await generate('hosted-image', 'valid');
		const standalone = await generate('hosted-image-only', 'standalone');
		await generate('hosted-image-invalid', 'invalid');
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...edition, env: images });
		const { data: { files } } = await request(origin, owner.path + '/files', 200, { cookie: owner.cookie });
		const generated = files.filter(file => file.path.includes('generated/'));
		assert.equal(generated.length, 2);
		const file = generated.find(item => item.writtenBy?.run === accepted.admitted.requestId);
		const imageOnlyFile = generated.find(item => item.writtenBy?.run === standalone.admitted.requestId);
		assert.ok(file && imageOnlyFile);
		assert.match(file.path, /generated\/[a-f0-9]{24}\.png$/u);
		assert.equal(file.type, 'image/png');
		assert.equal(file.size, Buffer.from(png, 'base64').length);
		await provenance(edition.name, schema, file.version, accepted.admitted);
		await provenance(edition.name, schema, imageOnlyFile.version, standalone.admitted);
		const { id } = parseViewLink(file.link);
		const path = owner.path + '/files/' + id + '?version=' + file.version;
		const response = await fetch(origin + path, { headers: { Cookie: owner.cookie }, signal: AbortSignal.timeout(10_000) });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('content-type'), 'application/octet-stream');
		assert.equal(response.headers.get('content-disposition'), 'attachment');
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(png, 'base64'));
		await request(origin, path, 404, { cookie: stranger.cookie });
		const replay = await submitFileAgent(origin, owner, accepted.prompt, 'hosted-image');
		assert.deepEqual(replay.admitted, accepted.admitted);
		assert.equal(await versionsOf(edition.name, schema, id), 1);
		const { data } = await request(origin, accepted.receipt, 200, { cookie: owner.cookie });
		assert.equal(data.status, 'completed');
		await assertImageReceipt(edition.name, schema, accepted.admitted, file);
		await assertImageReceipt(edition.name, schema, standalone.admitted, imageOnlyFile);
		await verifyRecoveredImage(edition, schema, origin, owner, images);
		await verifyRecoveredImage(edition, schema, origin, owner, images, true);
		console.log(edition.name + ' Notes retained private hosted images, recovered the original files and refused invalid output or account changes.');
	} finally {
		if (stop) assert.equal((await stop()).code, 0);
	}
}

/** Restores the original image and note after interruption, or verifies that a different account cannot continue. */
async function verifyRecoveredImage(edition, schema, origin, owner, env, changeAccount = false) {
	const name = changeAccount ? 'recover-image-changed-account' : 'recover-image';
	const path = '/mixed-' + name + '.md';
	const content = 'The original workspace revision from the image turn.';
	const { admitted, receipt } = await submitFileAgent(origin, owner, 'Generate an image and save a short text note.', name);
	let draft;
	const session = { name, image: 'mixed', index: 0, steps: [{
		name: 'file_write', input: () => ({ path, content }),
		check: value => assert.deepEqual(value, { path, link: draft.link, version: draft.version, created: true }),
	}], answer: () => 'Recovered the generated image and note.' };
	sessions.set(edition.name, session);
	const trigger = await rejectToolCheckpoint(edition.name, schema, admitted.requestId);
	let attempt;
	try {
		attempt = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
	} finally {
		await sql.query('DROP TRIGGER ' + trigger);
	}
	assert.ifError(session.failure);
	assert.equal(session.index, 1, attempt.stdout + attempt.stderr);
	const { data: { files } } = await request(origin, owner.path + '/files', 200, { cookie: owner.cookie });
	draft = files.find(file => file.path === path);
	const image = files.find(file => file.type === 'image/png' && file.writtenBy?.run === admitted.requestId);
	assert.ok(draft && image, 'The two original file commits must survive the interrupted tool result.');
	await assertImageReceipt(edition.name, schema, admitted, image);
	await makeRetryDue(edition.name, schema, admitted.jobId);
	const workerEnv = changeAccount ? { ...env, OPENAI_API_KEY: 'different-fixture-account', DB3_AI_API_KEY: 'different-fixture-account' } : env;
	const retried = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env: workerEnv, timeout: 40_000, killSignal: 'SIGKILL' });
	assert.ifError(session.failure);
	assert.equal(session.index, changeAccount ? 1 : 2, retried.stdout + retried.stderr);
	const { data: run } = await request(origin, receipt, 200, { cookie: owner.cookie });
	assert.equal(run.status, changeAccount ? 'failed' : 'completed', retried.stdout + retried.stderr);
	if (!changeAccount) assert.equal(run.text, session.answer());
	assert.equal(await download(origin, owner, draft.link, draft.version), content);
	await assertImageReceipt(edition.name, schema, admitted, image);
	assert.equal(await versionsOf(edition.name, schema, parseViewLink(draft.link).id), 1);
	assert.equal(await versionsOf(edition.name, schema, parseViewLink(image.link).id), 1);
}

/** Reads each edition's saved conversation to verify the compact image storage receipt. */
async function assertImageReceipt(edition, schema, admitted, file) {
	const statement = {
		TypeScript: `SELECT content_json AS item FROM ${schema}.ai_messages
			WHERE conversation_id=? AND tool_name='image_generation_call' AND tool_state='success'`,
		Go: `SELECT item FROM ${schema}.db3_go_ai_messages WHERE conversation_id=?`,
		Rust: `SELECT item FROM ${schema}.db3_ai_messages WHERE conversation_id=?`,
	}[edition];
	const [rows] = await sql.query(statement, [admitted.conversationId]);
	const receipts = rows.flatMap(({ item }) => {
		const value = typeof item === 'string' || Buffer.isBuffer(item) ? JSON.parse(item) : item;
		if (edition === 'TypeScript') return [value.result];
		if (edition === 'Go') return value.hostedImages ?? [];
		return value.kind === 'hosted_tool_call' && value.call?.type === 'image_generation' ? [value.call] : [];
	});
	assert.equal(receipts.length, 1, edition + ' must retain exactly one private image receipt across the interrupted turn.');
	assert.equal(receipts[0].stored.path, file.path);
	assert.equal(receipts[0].stored.version, file.version);
	assert.ok(!JSON.stringify(rows).includes(png), 'Saved responses and transcripts must reference private files without inline image bytes.');
}

/** Exercises real work admission, a separate queue process, workspace media and durable recovery of a pinned view. */
async function exercise(edition, endpoint, certificate) {
	const schema = 'notes_agent_files_' + randomBytes(6).toString('hex');
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const target = new URL(database);
	target.pathname = '/' + schema;
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const activityDirectory = lifecycleOnly ? resolve(directory, 'activity') : '';
	if (activityDirectory) await mkdir(activityDirectory, { mode: 0o700 });
	const providerURL = endpoint + '/' + edition.name + '/v1';
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port, DB3_DEMO_PORT: port,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb',
		DATABASE_URL: target.href, DB3_DEMO_DATABASE_URL: target.href,
		DB3_DATABASE_DSN: `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}@tcp(127.0.0.1:${target.port || 3306})/${schema}?parseTime=true`,
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_ATTACHMENT_MAX_BYTES: '1048576',
		DB3_DEMO_AI_MODE: 'live', OPENAI_API_KEY: 'workspace-file-fixture-only', OPENAI_BASE_URL: providerURL, OPENAI_MODEL: fixture.model,
		DB3_AI_API_KEY: 'workspace-file-fixture-only', DB3_AI_BASE_URL: providerURL, DB3_AI_MODEL: fixture.model, DB3_AI_CA_FILE: certificate,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_PROVIDER_CHAIN: '', OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_WEB_SEARCH_MAX_CALLS: '', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', DB3_NOTES_COMPACT_AFTER_TOKENS: '',
		DB3_NOTES_WORKSPACE_IMAGE_TOOL: '', DB3_NOTES_IMAGE_MODEL: '',
		DB3_NOTES_AGENT_ACTIVITY_DIR: activityDirectory,
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await sql.query('CREATE DATABASE ' + schema);
	let stop;
	let output = '';
	const host = {
		...edition, env,
		/** Keeps recent logs from the owned web process for failed checks. */
		onOutput(chunk) { output = (output + chunk).slice(-4_000); },
	};

	/** Checks the exit before a replacement without retrying an already stopped process. */
	async function stopHost() {
		const close = stop;
		stop = undefined;
		const exit = await close();
		assert.equal(exit.code, 0, `${edition.name} Notes stopped with ${exit.code ?? exit.signal}`);
		output = '';
	}

	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		if (!imageOnly) {
			prepare(edition.name + ' Workspace Notes installation', edition.command,
				[...edition.prefix, 'apps:install', 'workspace_notes'], edition.cwd, env);
		}
		stop = await start(host);
		const owner = await workspace(origin, 'owner');
		const stranger = await workspace(origin, 'stranger');
		if (imageOnly) {
			await stopHost();
			await verifyHostedImage(edition, schema, origin, owner, stranger, env);
			return;
		}
		await request(origin, owner.path + '/plugin', 200, { method: 'PUT', cookie: owner.cookie, body: { active: true } });
		if (lifecycleOnly) {
			await verifyQueuedLifecycle(edition, schema, origin, owner, stranger, env);
			return;
		}
		const sibling = await workspace(origin, 'sibling', owner.cookie);
		const { data: { file: foreign } } = await request(origin, stranger.path + '/files', 201, { method: 'POST', cookie: stranger.cookie, body: fixture.foreign });
		const queue = owner.path + '/file-assistant/queue';
		await request(origin, queue, 404, { method: 'POST', cookie: stranger.cookie, body: { message: fixture.first.prompt } });
		let first;
		let edited;
		/** Uses one real invocation of the dedicated worker per admitted turn. */
		async function turn(name, prompt, steps, answer, continuing, existingLink) {
			const body = { message: prompt, ...(continuing ? { conversationId: continuing } : {}) };
			const { data: admitted } = await request(origin, queue, 202, { method: 'POST', cookie: owner.cookie, body, idempotencyKey: name });
			const receipt = `/file-assistant/${admitted.conversationId}/runs/${admitted.requestId}`;
			assert.equal((await request(origin, owner.path + receipt, 200, { cookie: owner.cookie })).data.status, 'queued');
			await request(origin, sibling.path + receipt, 404, { cookie: owner.cookie });
			await request(origin, owner.path + receipt, 404, { cookie: stranger.cookie });
			if (name === 'initial') await verifyChannel(origin, owner, stranger, admitted.conversationId);
			const session = { name, steps, answer, existingLink, index: 0 };
			sessions.set(edition.name, session);
			const worker = await invoke(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 40_000, killSignal: 'SIGKILL' });
			assert.ifError(session.failure);
			let diagnostics = worker.stdout + worker.stderr;
			if (edition.name === 'Go' && session.index !== steps.length + 1) {
				const [rows] = await sql.query(`SELECT last_error FROM ${schema}.db3_go_jobs WHERE id=?`, [admitted.jobId]);
				diagnostics += JSON.stringify(rows);
			}
			assert.equal(session.index, steps.length + 1, diagnostics);
			assert.deepEqual((await request(origin, owner.path + receipt, 200, { cookie: owner.cookie })).data,
				{ ...admitted, status: 'completed', text: answer() });
			return admitted;
		}
		const initial = await turn('initial', fixture.first.prompt, [
			{ name: 'file_write', input: () => ({ path: 'reports/../discard.md', content: 'Rejected logical key' }), check: value => assert.ok(value.error) },
			{ name: 'file_write', input: () => ({ path: fixture.file, content: text1 }), check: value => {
				assert.equal(value.path, filePath);
				assert.equal(value.created, true);
				assert.equal(parseViewLink(value.link)?.kind, 'file');
				first = value;
			} },
		], () => `[Review](${first.link})`);
		await provenance(edition.name, schema, first.version, initial);
		assert.equal(await download(origin, owner, first.link), text1);
		const described = '/api/apps/workspace_notes/workspaces/' + owner.path.split('/').at(-1) + '/files/' + parseViewLink(first.link).id;
		const about = (await request(origin, described + '?about', 200, { cookie: owner.cookie })).data;
		const writtenBy = about.versions.find(version => version.id === first.version);
		assert.equal(writtenBy?.conversation, initial.conversationId);
		assert.equal(writtenBy?.run, initial.requestId);
		await stopHost();
		stop = await start(host);
		const itemID = parseViewLink(first.link).id;
		const second = await turn('revision', fixture.second.prompt, [
			{ name: 'file_write', input: () => ({ path: filePath, content: text2 }), check: value => {
				assert.equal(value.created, false);
				assert.equal(value.link, first.link);
				assert.notEqual(value.version, first.version);
				edited = value;
			} },
			{ name: 'file_read', input: () => ({ file: fixture.file, version: first.version }), check: value => {
				assert.deepEqual(value, { path: filePath, type: 'text/markdown', version: first.version, text: expectedFirstRead, truncated: false });
			} },
			{ name: 'file_read', input: () => ({ file: itemID, version: null }), check: value => {
				assert.deepEqual({ ...value, text: value.text.length }, { path: filePath, type: 'text/markdown', version: edited.version, text: 199_999, truncated: true });
				assert.ok(value.text === expectedSecondRead);
			} },
			{ name: 'file_list', input: () => ({}), check: value => {
				assert.equal(value.files.length, 1);
				assert.deepEqual({ ...value.files[0], updatedAt: 'timestamp' }, { path: filePath, link: first.link, type: 'text/markdown', updatedAt: 'timestamp' });
				assert.ok(Number.isFinite(Date.parse(value.files[0].updatedAt)));
			} },
			{ name: 'file_read', input: () => ({ file: foreign.id, version: foreign.version }), check: value => {
				assert.equal(value.error, 'No file has that path or id. Use file_list.');
			} },
		], () => `[Revised review](${edited.link})`, initial.conversationId, first.link);
		assert.equal(second.conversationId, initial.conversationId);
		await provenance(edition.name, schema, first.version, initial);
		await provenance(edition.name, schema, edited.version, second);
		assert.equal(await download(origin, owner, first.link, first.version), text1);
		assert.equal(await download(origin, owner, first.link), text2);
		const { data: { files } } = await request(origin, owner.path + '/files', 200, { cookie: owner.cookie });
		assert.equal(files.length, 1);
		assert.deepEqual(files[0].writtenBy, { conversation: second.conversationId, run: second.requestId });

		await turn('delete', fixture.delete, [
			{ name: 'file_delete', input: () => ({ file: itemID }), check: value => assert.deepEqual(value, { deleted: filePath }) },
		], () => 'Deleted the workspace review.', initial.conversationId, first.link);
		await request(origin, owner.path + '/files/' + itemID + '?version=' + first.version, 404, { cookie: owner.cookie });
		assert.equal(await download(origin, stranger, foreign.link), fixture.foreign.content);
		const fullText = fixture.maximum.fill.repeat(fixture.maximum.repeat);
		let full;
		const maximum = await turn('maximum', fixture.maximum.prompt, [
			{ name: 'file_write', input: () => ({ path: fixture.maximum.path, content: fullText }), check: value => {
				assert.equal(value.path, '/' + fixture.maximum.path);
				assert.equal(value.created, true);
				full = value;
			} },
		], () => `[Full draft](${full.link})`);
		await provenance(edition.name, schema, full.version, maximum);
		assert.ok(await download(origin, owner, full.link, full.version) === fullText, 'The configured maximum write preserved every character.');
		await verifyAttachmentLimit(origin, owner);
		await verifyCompetingWrites(edition, schema, origin, owner, env);
		await verifyRecoveredWrite(edition, schema, origin, owner, env);
		await verifyRetirement(edition, schema, origin, owner, sibling, env);
		console.log(edition.name + ' Notes ran all four scoped file tools and retained exact per-revision run attribution.');
		console.log(edition.name + ' Notes retained one link across worker/web writes and recovered its original write after a missing tool result.');
		console.log(edition.name + ' Notes hid every retired revision and preserved a new file during old-link cleanup.');
		await stopHost();
		await verifyHostedImage(edition, schema, origin, owner, stranger, env);
	} catch (error) {
		if (output) throw new Error(`${edition.name} Workspace Notes failed. Recent web output\n${output}`, { cause: error });
		throw error;
	} finally {
		sessions.delete(edition.name);
		try { await stop?.(); }
		finally { await sql.query('DROP DATABASE ' + schema); }
	}
}

try {
	const key = resolve(root, 'provider.key');
	const certificate = resolve(root, 'provider.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', certificate], { stdio: 'ignore', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(provider));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(certificate) }, provider));
	const editions = notesAiRoles(go, rust, root);
	sql = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of editions) {
		await verifyCompatibilityCase(caseId, edition.name, () => exercise(edition, edition.name === 'Go' ? secure : plain, certificate));
	}
} finally {
	try { await sql?.end(); }
	finally {
		try { await Promise.all(listeners.map(server => new Promise(closed => { server.close(closed); server.closeAllConnections(); }))); }
		finally { await rm(root, { recursive: true, force: true }); }
	}
}
