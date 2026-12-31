import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { chunkEmbeddingText } from '@db3.ai/app/ai';
import { availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-generation-v1.json', import.meta.url), 'utf8'));
const passageFixture = JSON.parse(await readFile(new URL('fixtures/embedding-passages-v1.json', import.meta.url), 'utf8'));
const passageNote = { title: 'Workspace passages', body: passageFixture.cases.find(sample => sample.name === 'sections-and-overlap').text.trim() };
const passageOptions = { maxTokens: 128, overlapTokens: 20 };
const expectedPassages = chunkEmbeddingText(passageNote.body, { ...passageOptions, context: `title: ${passageNote.title}` });
const searchByInput = new Map(Object.entries(fixture.semantic.notes).map(([name, note]) => [`${note.title}\n\n${note.body}`, { name, ...note }]));
searchByInput.set(`${fixture.semantic.notes.stale.title}\n\n${fixture.semantic.edited}`, {
	name: 'edited', leading: fixture.semantic.notes.stale.leading,
});
const alternateEmbeddingModel = fixture.embeddingModel + '-replacement';
const passageIndex = expectedPassages.findIndex(passage => passage.heading?.includes('Delivery'));
assert.ok(passageIndex > 0);
const localPNG = Buffer.from(fixture.png, 'base64');
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-generation-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const servers = [];
const calls = new Map();
const editionSchemas = new Map();
const providerFailures = [];
let admin;

/** Simulates only the configured provider HTTP endpoints and checks the actual wire body. */
async function model(req, reply) {
	try {
		const [, edition, version, ...parts] = req.url.split('/');
		const operation = parts.join('/');
		assert.ok(calls.has(edition) && version === 'v1' && req.method === 'POST');
		assert.equal(req.headers.authorization, 'Bearer notes-generation-fixture');
		let raw = '';
		for await (const chunk of req) {
			raw += chunk.toString();
			assert.ok(raw.length < 64_000);
		}
		const body = JSON.parse(raw);
		calls.get(edition).push(operation);
		let output;
		if (operation === 'embeddings') {
			const search = searchByInput.get(body.input);
			assert.equal(body.model, search?.name === 'otherModel' ? alternateEmbeddingModel : fixture.embeddingModel);
			assert.equal(body.encoding_format, 'float');
			if (body.input === `${fixture.limitedNote.title}\n\n${fixture.limitedNote.body}`) {
				reply.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' })
					.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Fixture request limit' } }));
				return;
			}
			const invalid = body.input === `${fixture.invalidNote.title}\n\n${fixture.invalidNote.body}`;
			if (!invalid && !search) assert.ok([`${fixture.note.title}\n\n${fixture.note.body}`, expectedPassages[passageIndex].input].includes(body.input));
			const embedding = search ? [...search.leading, ...Array(fixture.semantic.dimensions - search.leading.length).fill(0)] : fixture.vector;
			output = { object: 'list', model: body.model, usage: fixture.embeddingUsage,
				data: invalid ? [] : [{ object: 'embedding', index: 0, embedding }] };
		} else if (operation === 'responses') {
			output = directResponse(body);
			await assertDirectInputs(edition, body.input, body.instructions);
			if (output.status === 'rejected') {
				reply.writeHead(422, { 'Content-Type': 'application/json' })
					.end(JSON.stringify({ error: { code: 'invalid_request', message: 'Simulated provider refusal' } }));
				return;
			}
		} else {
			assert.equal(operation, 'images/generations');
			assert.equal(body.model, fixture.imageModel);
			assert.equal(body.output_format, 'png');
			assert.equal(body.size, '1024x1024');
			assert.equal(body.quality, 'low');
			const invalid = body.prompt.includes(fixture.invalidNote.title);
			if (!invalid) assert.equal(body.prompt, fixture.imagePrompt);
			const unusableURL = `http://127.0.0.1:${req.socket.localPort}/${edition}/v1/rejected-generated-url`;
			output = { created: 1, data: [invalid ? { url: unusableURL } : { b64_json: fixture.png }], usage: fixture.imageUsage };
		}
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(output));
	} catch (error) {
		providerFailures.push(error);
		reply.writeHead(500).end();
	}
}

/** Verifies direct Responses transport for both plain output and closed schema requests. */
function directResponse(body) {
	const { direct } = fixture;
	assert.equal(body.model, fixture.textModel);
	assert.equal(body.store, false);
	assert.equal(body.service_tier, 'default');
	assert.equal(body.max_output_tokens, 400);
	assert.match(body.instructions, /^Summarise the supplied note/);
	assert.equal(body.previous_response_id, undefined);
	assert.equal(body.tools, undefined);
	const submitted = [direct.note.body, direct.edited, direct.invalid, direct.failed, direct.private]
		.find(content => body.input === `${direct.note.title}\n\n${content}`);
	assert.ok(submitted, 'Direct generation must send the current prompt without replaying an earlier turn.');
	const structured = submitted === direct.edited || submitted === direct.invalid;
	if (structured) {
		const format = body.text?.format;
		assert.equal(format?.type, 'json_schema');
		assert.equal(format.name, 'note_summary');
		assert.equal(format.strict, true);
		assert.equal(format.schema.type, 'object');
		assert.equal(format.schema.additionalProperties, false);
		assert.deepEqual([...format.schema.required].sort(), ['nextSteps', 'summary']);
		assert.equal(format.schema.properties.summary.type, 'string');
		assert.equal(format.schema.properties.nextSteps.type, 'array');
		assert.equal(format.schema.properties.nextSteps.items.type, 'string');
	} else {
		assert.equal(body.text, undefined);
	}
	if (submitted === direct.failed) return { status: 'rejected' };
	const text = structured ? JSON.stringify(submitted === direct.invalid ? direct.wrongData : direct.data) : direct.text;
	return {
		id: 'resp_notes_generation_fixture', object: 'response', status: 'completed', model: body.model,
		service_tier: 'default', usage: direct.usage,
		output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
	};
}

/** Confirms the expected inputs were saved before the provider request arrived. */
async function assertDirectInputs(edition, input, instructions) {
	const schema = editionSchemas.get(edition);
	let messages;
	if (edition === 'TypeScript') {
		[messages] = await admin.query(`SELECT m.role,m.content AS text FROM ${schema}.ai_messages m
			JOIN ${schema}.ai_requests r ON r.id=m.ai_request_id WHERE r.operation LIKE 'responses.create%' AND r.status='pending'
			ORDER BY m.sequence`);
	} else if (edition === 'Go') {
		const [rows] = await admin.query(`SELECT m.item FROM ${schema}.db3_go_ai_messages m
			JOIN ${schema}.db3_go_ai_requests r ON r.id=m.request_id WHERE r.direct_operation LIKE 'responses.create%' AND r.status='pending'
			ORDER BY m.sequence_number`);
		messages = rows.map(row => {
			const item = json(row.item);
			return { role: item.Role, text: item.Text };
		});
	} else {
		const [rows] = await admin.query(`SELECT m.item FROM ${schema}.db3_ai_messages m
			JOIN ${schema}.db3_ai_requests r ON r.id=m.request_id WHERE r.operation LIKE 'responses.create%' AND r.status='pending'
			ORDER BY m.sequence_number`);
		messages = rows.map(row => {
			const item = json(row.item);
			return { role: item.role, text: item.content };
		});
	}
	const unsaved = input === `${fixture.direct.note.title}\n\n${fixture.direct.private}`;
	assert.deepEqual(messages, unsaved ? [] : [{ role: 'system', text: instructions }, { role: 'user', text: input }]);
}

/** Tracks an owned loopback listener so cleanup also runs when an assertion fails. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Creates a real Notes identity and obtains its ordinary session cookie. */
async function register(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: { name: 'Generation fixture', email, password: 'fixture-password-123' } });
	assert.ok(cookie);
	return cookie;
}

/** Decodes either a JSON database value or a driver-decoded JSON document. */
function json(value) { return typeof value === 'string' || Buffer.isBuffer(value) ? JSON.parse(value) : value; }

/** Reads only the durable outcome and normalized generated artifact under each edition's real schema. */
async function audit(edition, schema, id, kind) {
	if (edition === 'TypeScript') {
		const [[row]] = await admin.query(`SELECT status,response,input_tokens,total_tokens,cost_usd FROM ${schema}.ai_requests WHERE id=?`, [id]);
		const result = json(row.response);
		const output = kind === 'image' ? result : result.data[0].embedding;
		return { row, output, usage: { input: Number(row.input_tokens), total: Number(row.total_tokens), cost: decimal(row.cost_usd) } };
	}
	if (edition === 'Go') {
		const [[row]] = await admin.query(`SELECT status,direct_output,direct_usage FROM ${schema}.db3_go_ai_requests WHERE id=?`, [id]);
		const result = json(row.direct_output);
		const measured = json(row.direct_usage);
		return { row, output: kind === 'image' ? result.stored : result,
			usage: { input: measured.inputTokens, total: measured.totalTokens, cost: measured.costUSD } };
	}
	const [[row]] = await admin.query(`SELECT status,response FROM ${schema}.db3_ai_requests WHERE id=?`, [id]);
	const result = json(row.response);
	const measured = result.usage;
	return { row, output: kind === 'image' ? result.generation_output.stored : result.generation_output,
		usage: { input: measured.input_tokens, total: measured.total_tokens, cost: measured.cost_usd } };
}

/** Converts persisted decimals without changing an unpriced request into a free request. */
function decimal(value) { return value == null ? null : Number(value); }

/** Creates a real owned note through the launcher rather than seeding app rows directly. */
async function createNote(origin, cookie, body) {
	return (await request(origin, '/api/notes', 201, { method: 'POST', cookie, body })).data.note.id;
}

/** Counts all direct and auxiliary audit records to prove that opting out keeps no transcript material. */
async function directCounts(edition, schema) {
	const table = edition === 'TypeScript' ? 'ai_' : edition === 'Go' ? 'db3_go_ai_' : 'db3_ai_';
	const [[row]] = await admin.query(`SELECT
		(SELECT COUNT(*) FROM ${schema}.${table}conversations) AS conversations,
		(SELECT COUNT(*) FROM ${schema}.${table}requests) AS requests,
		(SELECT COUNT(*) FROM ${schema}.${table}messages) AS messages`);
	return row;
}

/** Reads the logical response rows and actual reported totals without confusing Rust attempt rows with logical calls. */
async function directAudit(edition, schema, id) {
	if (edition === 'TypeScript') {
		const [rows] = await admin.query(`SELECT id,status,total_tokens AS total,cost_usd FROM ${schema}.ai_requests WHERE conversation_id=? AND operation LIKE 'responses.create%'`, [id]);
		return rows.map(row => ({ ...row, cost: decimal(row.cost_usd) }));
	}
	if (edition === 'Go') {
		const [rows] = await admin.query(`SELECT id,status,direct_usage FROM ${schema}.db3_go_ai_requests WHERE conversation_id=? AND direct_operation LIKE 'responses.create%'`, [id]);
		return rows.map(row => ({ ...row, total: json(row.direct_usage)?.totalTokens, cost: json(row.direct_usage)?.costUSD ?? null }));
	}
	const [rows] = await admin.query(`SELECT id,status,response FROM ${schema}.db3_ai_requests WHERE conversation_id=? AND operation LIKE 'responses.create%'`, [id]);
	return rows.map(row => ({ ...row, total: json(row.response)?.usage?.total_tokens, cost: json(row.response)?.usage?.cost_usd ?? null }));
}

/** Exercises direct Notes generation, transcript isolation and audit behavior through the ordinary API. */
async function exerciseSummaries(edition, schema, origin, owner, other) {
	const { direct } = fixture;
	const id = await createNote(origin, owner, direct.note);
	const otherOwnedNote = await createNote(origin, owner, direct.note);
	const note = '/api/notes/' + id;
	const summary = note + '/summarise';
	const post = { method: 'POST', cookie: owner };
	/** Replaces saved content using the public Notes edit route. */
	const edit = body => request(origin, note, 200, { method: 'PATCH', cookie: owner, body: { body } });
	await request(origin, summary, 404, { method: 'POST', cookie: other });
	await request(origin, summary, 400, { ...post, body: { format: 'unsupported' } });
	const first = (await request(origin, summary, 200, post)).data;
	assert.equal(first.text, direct.text);
	assert.match(first.conversationId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
	assert.match(first.aiRequestId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
	assert.equal(first.aiResponseId, first.aiRequestId);
	const conversationId = first.conversationId;
	const summaries = note + '/summaries';
	const history = summaries + '/' + conversationId;
	await request(origin, history, 404, { cookie: other });
	await request(origin, summaries, 404, { cookie: other });
	await request(origin, `/api/notes/${otherOwnedNote}/summaries/${conversationId}`, 404, { cookie: owner });
	await request(origin, `/api/notes/${otherOwnedNote}/summarise`, 404, { ...post, body: { conversationId } });

	await edit(direct.edited);
	const structured = { ...post, body: { format: 'structured', conversationId } };
	const second = (await request(origin, summary, 200, structured)).data;
	assert.deepEqual(second.data, direct.data);
	assert.equal(second.conversationId, conversationId);
	assert.equal(second.aiResponseId, second.aiRequestId);
	assert.notEqual(second.aiRequestId, first.aiRequestId);
	await edit(direct.invalid);
	await request(origin, summary, 502, structured);
	await edit(direct.failed);
	await request(origin, summary, 502, { ...post, body: { conversationId } });
	const audits = await directAudit(edition, schema, conversationId);
	assert.equal(audits.length, 4);
	assert.equal(audits.filter(row => row.status === 'failed').length, 1);
	for (const row of audits.filter(row => row.status === 'completed')) {
		assert.equal(Number(row.total), direct.usage.total_tokens);
		assert.equal(row.cost, fixture.costUSD.text);
	}
	assert.equal(audits.find(row => row.status === 'failed').cost, null);
	assert.equal(audits.filter(row => row.status === 'completed').length, 3);
	assert.ok(audits.some(row => row.id === first.aiRequestId));
	assert.ok(audits.some(row => row.id === second.aiRequestId));
	await edit(direct.private);
	const counts = await directCounts(edition, schema);
	const unsaved = (await request(origin, summary, 200, { ...post, body: { conversationId, saveAiResponse: false } })).data;
	assert.deepEqual(unsaved, { text: direct.text, aiRequestId: null, aiResponseId: null, conversationId: null });
	assert.deepEqual(await directCounts(edition, schema), counts);
	const messages = [
		{ role: 'user', text: `${direct.note.title}\n\n${direct.note.body}` },
		{ role: 'assistant', text: direct.text },
		{ role: 'user', text: `${direct.note.title}\n\n${direct.edited}` },
		{ role: 'assistant', text: JSON.stringify(direct.data) },
		{ role: 'user', text: `${direct.note.title}\n\n${direct.invalid}` },
		{ role: 'assistant', text: JSON.stringify(direct.wrongData) },
		{ role: 'user', text: `${direct.note.title}\n\n${direct.failed}` },
	];
	const expected = { conversationId, messages };
	assert.deepEqual((await request(origin, history, 200, { cookie: owner })).data, expected);
	await assertSummaryDiscovery(origin, summaries, owner, conversationId);
	await edit(direct.note.body);
	const secondHistory = (await request(origin, summary, 200, post)).data.conversationId;
	const outsideFamily = (await request(origin, `/api/notes/${otherOwnedNote}/summarise`, 200, post)).data.conversationId;
	await seedSummaryPresentation(edition, schema, conversationId, secondHistory, outsideFamily);
	const example = { history, summaries, expected, secondHistory, outsideFamily };
	await request(origin, summaries + '?search=checkout', 404, { cookie: other });
	await request(origin, history + '?limit=2', 404, { cookie: other });
	await request(origin, `/api/notes/${otherOwnedNote}/summaries/${conversationId}?limit=2`, 404, { cookie: owner });
	await assertSummaryFamily(origin, owner, example);
	return example;
}

/** A replacement host can discover the saved transcript from the owned note alone. */
async function assertSummaryDiscovery(origin, path, cookie, id) {
	const { conversations } = (await request(origin, path, 200, { cookie })).data;
	assert.equal(conversations.length, 1);
	assert.equal(conversations[0].id, id);
	assert.equal(conversations[0].title, 'Note summary');
	assert.ok(Number.isFinite(Date.parse(conversations[0].updatedAt)));
}

/** Gives three real transcripts known descriptions and an identical timestamp for the tie case. */
async function seedSummaryPresentation(edition, schema, first, second, outside) {
	const table = edition === 'TypeScript' ? 'ai_conversations' : edition === 'Go' ? 'db3_go_ai_conversations' : 'db3_ai_conversations';
	const stamp = edition === 'Rust' ? 'updated_at_ms' : 'updated_at';
	const value = edition === 'Rust' ? Date.UTC(2026, 11, 12, 12) : '2026-12-12 12:00:00';
	await admin.execute(`UPDATE ${schema}.${table} SET ${stamp}=?,summary=?,icon=? WHERE id IN (?,?)`,
		[value, 'Checkout is 100% ready. Review tag_A.', '🎨', first, outside]);
	await admin.execute(`UPDATE ${schema}.${table} SET ${stamp}=?,title=?,summary=? WHERE id=?`,
		[value, 'Release plan', 'Checkout is 100X ready. Review tagXA.', second]);
}

/** Checks literal search, tied cursors, confinement and backward transcript paging without a provider call. */
async function assertSummaryFamily(origin, cookie, { history, summaries, expected, secondHistory, outsideFamily }) {
	const list = async suffix => (await request(origin, summaries + suffix, 200, { cookie })).data.conversations;
	const newest = await list('?limit=1');
	assert.equal(newest.length, 1);
	const next = await list('?limit=1&before=' + encodeURIComponent(newest[0].cursor));
	assert.equal(next.length, 1);
	assert.deepEqual([...newest, ...next].map(item => item.id), [expected.conversationId, secondHistory].sort().reverse());
	assert.equal((await list('?before=' + encodeURIComponent(next[0].cursor))).length, 0);
	assert.deepEqual((await list('?exclude=' + expected.conversationId)).map(item => item.id), [secondHistory]);
	for (const search of ['note ready', '%', 'tag_A']) {
		const result = await list('?search=' + encodeURIComponent(search));
		assert.deepEqual(result.map(item => item.id), [expected.conversationId]);
		assert.equal(result[0].summary, 'Checkout is 100% ready. Review tag_A.');
		assert.equal(result[0].icon, '🎨');
		assert.equal(result[0].agent, 'NoteSummary');
		assert.equal(result[0].status, null);
	}
	assert.deepEqual((await list('?search=invoices')).map(item => item.id), []);
	await request(origin, summaries + '/' + outsideFamily + '?limit=2', 404, { cookie });
	await request(origin, summaries + '?before=invalid-cursor', 400, { cookie });
	await request(origin, summaries + '?limit=51', 400, { cookie });
	await request(origin, summaries + '?limit=1&limit=2', 400, { cookie });
	await request(origin, history + '?before=-1', 400, { cookie });
	const recovered = [];
	let cursor = null;
	for (let page = 0; page < 4; page++) {
		const { data } = await request(origin, history + '?limit=2' + (cursor === null ? '' : '&before=' + cursor), 200, { cookie });
		assert.equal(data.conversationId, expected.conversationId);
		assert.ok(data.messages.length <= 2);
		for (const item of data.messages) assert.ok(Number.isFinite(Date.parse(item.at)));
		recovered.unshift(...data.messages.map(({ role, text }) => ({ role, text })));
		cursor = data.older;
		if (cursor === null) break;
		assert.ok(Number.isSafeInteger(cursor));
	}
	assert.equal(cursor, null);
	assert.deepEqual(recovered, expected.messages);
}

/** Creates a real note and obtains a retained whole-note embedding through the configured provider. */
async function searchNote(origin, cookie, name) {
	const { title, body } = fixture.semantic.notes[name];
	const id = await createNote(origin, cookie, { title, body });
	const path = '/api/notes/' + id;
	const { data: { requestId, vector } } = await request(origin, path + '/embedding', 200, {
		method: 'POST', cookie, body: { retainResult: true },
	});
	assert.equal(vector.length, fixture.semantic.dimensions);
	return { id, path, title, requestId };
}

/** Orders tied candidates by their canonical IDs, which have the same case and length. */
function orderByNoteID(notes) {
	return [...notes].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/** Checks persisted ranking, inclusive distance cutoffs and tie-breaking before the limit. */
async function assertRelated(origin, cookie, notes) {
	const { query, exact, near, nearTwin, far } = notes;
	const expected = [exact, ...orderByNoteID([near, nearTwin]), far];
	const lookup = { method: 'POST', cookie, body: { requestId: query.requestId } };
	const { data: { notes: matches } } = await request(origin, query.path + '/related', 200, lookup);
	assert.deepEqual(matches.map(({ id, title }) => ({ id, title })), expected.map(({ id, title }) => ({ id, title })));
	const distances = [0, fixture.semantic.nearDistance, fixture.semantic.nearDistance, fixture.semantic.farDistance];
	for (const [index, match] of matches.entries()) {
		assert.ok(Math.abs(match.distance - distances[index]) < 0.00001);
		assert.deepEqual(Object.keys(match).sort(), ['distance', 'id', 'title']);
	}
	for (const [options, count] of [
		[{ maxDistance: 0 }, 1], [{ limit: 2 }, 2],
		[{ maxDistance: fixture.semantic.maxDistance }, 3], [{ maxDistance: fixture.semantic.farDistance }, 4],
	]) {
		assert.deepEqual((await request(origin, query.path + '/related', 200, {
			...lookup, body: { ...lookup.body, ...options },
		})).data.notes, matches.slice(0, count));
	}
}

/** Checks current-source filtering before ranking, explicit indexing and owner authorization. */
async function indexSearchNotes(origin, owner, other) {
	const notes = {};
	for (const name of ['query', 'exact', 'near', 'nearTwin', 'far', 'stale', 'outsider', 'retainedOnly', 'zero']) {
		const cookie = name === 'outsider' ? other : owner;
		const note = notes[name] = await searchNote(origin, cookie, name);
		if (name !== 'retainedOnly' && name !== 'zero') {
			await request(origin, note.path + '/embedding-index', 204, { method: 'POST', cookie, body: { requestId: note.requestId } });
		}
	}
	const { query, near, stale, zero } = notes;
	for (const operation of ['embedding-index', 'related']) {
		await request(origin, zero.path + '/' + operation, 422, { method: 'POST', cookie: owner, body: { requestId: zero.requestId } });
	}
	await request(origin, near.path + '/embedding-index', 404, { method: 'POST', cookie: other, body: { requestId: near.requestId } });
	await request(origin, near.path + '/embedding-index', 404, { method: 'POST', cookie: owner, body: { requestId: query.requestId } });
	await request(origin, query.path + '/related', 404, { method: 'POST', cookie: other, body: { requestId: query.requestId } });
	await request(origin, query.path + '/related', 400, { method: 'POST', cookie: owner, body: { requestId: query.requestId, limit: 21 } });
	await request(origin, stale.path, 200, { method: 'PATCH', cookie: owner, body: { body: fixture.semantic.edited } });
	await request(origin, stale.path + '/embedding-index', 404, { method: 'POST', cookie: owner, body: { requestId: stale.requestId } });
	await assertRelated(origin, owner, notes);
	return notes;
}

/** Verifies the same authorized, durable outcomes while replacing the web process. */
async function exercise(edition, provider, cert) {
	const schema = 'notesgeneration_' + randomBytes(6).toString('hex');
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const local = resolve(root, edition.name);
	await mkdir(local);
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port || 3306})/${schema}?parseTime=true`;
	const baseURL = `${provider}/${edition.name}/v1`;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.toString(),
		DB3_DATABASE_DSN: dsn, DB3_DEMO_DATABASE_URL: db.toString(), DB3_DEMO_DATA_ROOT: local, DB3_DEMO_PORT: String(port),
		DB3_NOTES_FILES: resolve(local, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '', DB3_NOTES_ATTACHMENT_MAX_BYTES: '1048576',
		DB3_DEMO_AI_MODE: 'live', DB3_AI_API_KEY: 'notes-generation-fixture', DB3_AI_MODEL: fixture.textModel, DB3_AI_BASE_URL: baseURL,
		DB3_AI_CA_FILE: cert, OPENAI_API_KEY: 'notes-generation-fixture', OPENAI_MODEL: fixture.textModel, OPENAI_BASE_URL: baseURL,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', DB3_AI_RATE_LIMIT_SCOPE: 'notes-generation-fixture', AI_RATE_LIMITER_DISABLED: 'false',
		DB3_NOTES_EMBEDDING_MODEL: fixture.embeddingModel, DB3_NOTES_IMAGE_MODEL: fixture.imageModel,
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '',
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_IMAGE_CACHE_DISK: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		GOOGLE_AUTH_CLIENT_ID: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	calls.set(edition.name, []);
	await admin.query('CREATE DATABASE ' + schema);
	editionSchemas.set(edition.name, schema);
	const host = { ...edition, env };
	let stop;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start(host);
		const owner = await register(origin, 'owner@example.test');
		const other = await register(origin, 'other@example.test');
		const saved = await createNote(origin, owner, fixture.note);
		const duplicateText = await createNote(origin, owner, fixture.note);
		const invalid = await createNote(origin, owner, fixture.invalidNote);
		const limited = await createNote(origin, owner, fixture.limitedNote);
		const page = await createNote(origin, owner, passageNote);
		const path = `/api/notes/${saved}`;
		const passagePath = `/api/notes/${page}/embedding-passages`;
		const post = { method: 'POST', cookie: owner };
		await request(origin, path + '/embedding', 404, { method: 'POST', cookie: other, body: {} });
		await request(origin, path + '/illustration', 404, { method: 'POST', cookie: other });
		await request(origin, passagePath, 404, { method: 'POST', cookie: other, body: passageOptions });
		const preview = (await request(origin, passagePath, 200, { ...post, body: passageOptions })).data;
		assert.deepEqual(preview, { passages: expectedPassages });
		await request(origin, passagePath, 400, { ...post, body: { ...passageOptions, passageIndex: expectedPassages.length } });
		await request(origin, passagePath, 400, { ...post, body: { maxTokens: 64, overlapTokens: 32 } });
		assert.deepEqual(calls.get(edition.name), []);

		const compact = (await request(origin, path + '/embedding', 200, { ...post, body: {} })).data;
		const retained = (await request(origin, path + '/embedding', 200, { ...post, body: { retainResult: true } })).data;
		for (const result of [compact, retained]) {
			assert.deepEqual(result.vector, fixture.vector);
			assert.equal(result.model, fixture.embeddingModel);
			assert.match(result.requestId, /^[0-9A-HJKMNP-TV-Z]{26}$/);
		}
		assert.notEqual(compact.requestId, retained.requestId);
		const compactAudit = await audit(edition.name, schema, compact.requestId, 'embedding');
		assert.equal(compactAudit.row.status, 'completed');
		assert.equal(compactAudit.output.dimensions, fixture.vector.length);
		assert.equal(compactAudit.output.vector, undefined);
		assert.deepEqual(compactAudit.usage, { input: fixture.embeddingUsage.prompt_tokens, total: fixture.embeddingUsage.total_tokens, cost: fixture.costUSD.embedding });
		const retainedAudit = await audit(edition.name, schema, retained.requestId, 'embedding');
		assert.deepEqual(Array.isArray(retainedAudit.output) ? retainedAudit.output : retainedAudit.output.vector, fixture.vector);
		await request(origin, path + `/embedding/${compact.requestId}`, 404, { cookie: owner });
		await request(origin, `/api/notes/${duplicateText}/embedding/${retained.requestId}`, 404, { cookie: owner });

		const illustrated = (await request(origin, path + '/illustration', 201, post)).data;
		const attachment = illustrated.attachment;
		assert.equal(illustrated.model, fixture.imageModel);
		assert.deepEqual(attachment, { id: attachment.id, name: 'note-illustration.png', mimeType: 'image/png', size: localPNG.length });
		const imageAudit = await audit(edition.name, schema, illustrated.requestId, 'image');
		assert.equal(imageAudit.row.status, 'completed');
		assert.deepEqual(imageAudit.output, attachment);
		assert.ok(!JSON.stringify(imageAudit.row).includes(fixture.png));
		assert.deepEqual(imageAudit.usage, { input: fixture.imageUsage.input_tokens, total: fixture.imageUsage.total_tokens, cost: fixture.costUSD.image });
		const refusedPath = `/api/notes/${invalid}`;
		await request(origin, refusedPath + '/embedding', 502, { ...post, body: {} });
		await request(origin, refusedPath + '/illustration', 502, post);
		assert.deepEqual((await request(origin, refusedPath + '/attachments', 200, { cookie: owner })).data.attachments, []);
		const selected = (await request(origin, passagePath, 200, { ...post, body: { ...passageOptions, passageIndex, retainResult: true } })).data;
		assert.deepEqual(selected.passage, expectedPassages[passageIndex]);
		assert.deepEqual(selected.embedding.vector, fixture.vector);
		assert.equal(selected.embedding.model, fixture.embeddingModel);
		assert.match(selected.embedding.requestId, /^[0-9A-HJKMNP-TV-Z]{26}$/);
		const recoverPassage = { ...passageOptions, passageIndex, requestId: selected.embedding.requestId };
		await request(origin, passagePath, 404, { ...post, body: { ...recoverPassage, passageIndex: 0 } });
		await request(origin, `/api/notes/${limited}/embedding`, 429, { ...post, body: {} });
		const summaryOwner = await register(origin, 'summary-owner@example.test');
		const summaries = await exerciseSummaries(edition.name, schema, origin, summaryOwner, other);
		const searchOwner = await register(origin, 'search-owner@example.test');
		await request(origin, path + '/embedding-index', 404, { ...post, body: { requestId: compact.requestId } });
		await request(origin, path + '/embedding-index', 422, { ...post, body: { requestId: retained.requestId } });
		const search = await indexSearchNotes(origin, searchOwner, other);

		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		const history = path + `/embedding/${retained.requestId}`;
		assert.deepEqual((await request(origin, history, 200, { cookie: owner })).data, retained);
		await assertRelated(origin, searchOwner, search);
		assert.deepEqual((await request(origin, summaries.history, 200, { cookie: summaryOwner })).data, summaries.expected);
		await assertSummaryFamily(origin, summaryOwner, summaries);
		assert.deepEqual((await request(origin, passagePath, 200, { ...post, body: recoverPassage })).data, selected);
		await request(origin, passagePath, 404, { method: 'POST', cookie: other, body: recoverPassage });
		await request(origin, `/api/notes/${page}`, 200, { method: 'PATCH', cookie: owner, body: { body: passageNote.body.replaceAll('Delivery', 'Dispatch') } });
		await request(origin, passagePath, 404, { ...post, body: recoverPassage });
		await request(origin, history, 404, { cookie: other });
		const download = path + `/attachments/${attachment.id}`;
		await request(origin, download, 404, { cookie: other });
		const bytes = await fetch(origin + download, { headers: { Cookie: owner }, signal: AbortSignal.timeout(5_000) });
		assert.equal(bytes.status, 200);
		assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), localPNG);
		await request(origin, path, 200, { method: 'PATCH', cookie: owner, body: { body: fixture.editedBody } });
		await request(origin, history, 404, { cookie: owner });
		await request(origin, path, 200, { method: 'PATCH', cookie: owner, body: { body: fixture.note.body } });
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...host, env: { ...env, DB3_NOTES_EMBEDDING_MODEL: alternateEmbeddingModel } });
		await request(origin, history, 404, { cookie: owner });
		const alternate = await searchNote(origin, searchOwner, 'otherModel');
		await request(origin, alternate.path + '/embedding-index', 204, {
			method: 'POST', cookie: searchOwner, body: { requestId: alternate.requestId },
		});
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		await assertRelated(origin, searchOwner, search);
		const deleted = await request(origin, search.near.path, 200, { method: 'DELETE', cookie: searchOwner });
		assert.equal(deleted.data.ok, true);
		const storage = { TypeScript: 'notes_semantic_embeddings', Go: 'db3_go_note_embeddings', Rust: 'demo_note_embeddings' }[edition.name];
		const [[{ remaining }]] = await admin.query(`SELECT COUNT(*) AS remaining FROM ${schema}.${storage} WHERE note_id=?`, [search.near.id]);
		assert.equal(Number(remaining), 0);
		const { data: afterDelete } = await request(origin, search.query.path + '/related', 200, {
			method: 'POST', cookie: searchOwner, body: { requestId: search.query.requestId },
		});
		assert.deepEqual(afterDelete.notes.map(note => note.id), [search.exact.id, search.nearTwin.id, search.far.id]);
		const { data: updatedEmbedding } = await request(origin, search.stale.path + '/embedding', 200, {
			method: 'POST', cookie: searchOwner, body: { retainResult: true },
		});
		await request(origin, search.stale.path + '/embedding-index', 204, {
			method: 'POST', cookie: searchOwner, body: { requestId: updatedEmbedding.requestId },
		});
		const { data: afterReindex } = await request(origin, search.query.path + '/related', 200, {
			method: 'POST', cookie: searchOwner, body: { requestId: search.query.requestId, maxDistance: 0 },
		});
		assert.deepEqual(afterReindex.notes, orderByNoteID([search.exact, search.stale]).map(({ id, title }) => ({ id, title, distance: 0 })));
		assert.deepEqual(calls.get(edition.name), [
			'embeddings', 'embeddings', 'images/generations', 'embeddings', 'images/generations', 'embeddings', 'embeddings',
			...Array(7).fill('responses'),
			...Array(11).fill('embeddings'),
		]);
		assert.deepEqual(providerFailures, []);
		console.log(`${edition.name} Notes matched saved embedding recovery, related-note ranking, private images, paged summary history and durable cost`);
	} finally {
		editionSchemas.delete(edition.name);
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const cert = resolve(root, 'provider.pem');
	const key = resolve(root, 'provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(model));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(cert) }, model));
	const editions = notesWebRoles(go, rust, notesFixtureBinaries(go, rust, root));
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
		password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of editions) {
		await verifyCompatibilityCase('ai.notes-generation.v1', edition.name,
			() => exercise(edition, edition.name === 'Go' ? secure : plain, cert));
	}
} finally {
	try { await admin?.end(); } finally {
		try {
			await Promise.all(servers.map(server => new Promise(closed => {
				server.close(closed);
				server.closeAllConnections();
			})));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}
