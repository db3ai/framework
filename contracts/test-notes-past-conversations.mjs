import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { builtInSkills } from '@db3.ai/app/ai';
import { availablePort, notesAiRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply both native checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mariadb:', 'mysql:'].includes(database.protocol) && database.hostname === '127.0.0.1');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-past-conversations-v1.json', import.meta.url), 'utf8'));
const skillFixture = JSON.parse(await readFile(new URL('fixtures/agent-skills-v1.json', import.meta.url), 'utf8')).notes;
const publishedSkill = builtInSkills().find(item => item.name === skillFixture.skill);
const skillFiles = Object.entries(skillFixture.fileDigests).map(([path, digest]) => {
	const content = publishedSkill?.files?.[path];
	assert.equal(typeof content, 'string', `The published skill must include ${path}.`);
	assert.equal(createHash('sha256').update(content).digest('hex'), digest, `The published skill changed ${path}.`);
	return content;
});
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-past-'));
const runFile = promisify(execFile);
const servers = [];
const cases = new Map();
let admin;

/** Starts an owned provider listener on loopback. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return '127.0.0.1:' + server.address().port;
}

/** Builds one serializable item for a Responses provider-owned message. */
function message(id, text) {
	return { type: 'message', id, role: 'assistant', status: 'completed',
		content: [{ type: 'output_text', text, annotations: [] }] };
}

/** Emits the same provider items as either Responses or Chat Completions. */
function respond(reply, body, id, output, chat = false) {
	if (chat) {
		const calls = output.filter(item => item.type === 'function_call').map(item => ({
			id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments },
		}));
		const content = output.find(item => item.type === 'message')?.content[0].text ?? null;
		const finish = calls.length ? 'tool_calls' : 'stop';
		const usage = { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 };
		const assistant = { role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}) };
		const envelope = { id, created: 1, model: body.model };
		if (!body.stream) {
			reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...envelope,
				object: 'chat.completion', choices: [{ index: 0, message: assistant, finish_reason: finish }], usage }));
			return;
		}
		const chunks = [
			{ choices: [{ index: 0, delta: { ...assistant, ...(calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call })) } : {}) }, finish_reason: null }] },
			{ choices: [{ index: 0, delta: {}, finish_reason: finish }] },
			{ choices: [], usage },
		];
		reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(chunks.map(chunk =>
			'data: ' + JSON.stringify({ ...envelope, object: 'chat.completion.chunk', ...chunk }) + '\n\n').join('') + 'data: [DONE]\n\n');
		return;
	}
	const response = { id, object: 'response', created_at: 1, model: body.model, status: 'completed',
		output, error: null, usage: { input_tokens: 24, output_tokens: 8, total_tokens: 32 } };
	if (!body.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [{ type: 'response.created', response: { ...response, output: [], usage: null, status: 'in_progress' } },
		...output.flatMap((item, output_index) => [
			{ type: 'response.output_item.added', output_index, item },
			{ type: 'response.output_item.done', output_index, item },
		]), { type: 'response.completed', response }];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		'data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join(''));
}

/** Normalizes Chat Completions tool results to the same assertions as Responses items. */
function normalizedRequest(body, chat) {
	if (!chat) return body;
	return { ...body,
		input: body.messages.map(item => item.role === 'tool'
			? { type: 'function_call_output', call_id: item.tool_call_id, output: item.content }
			: item),
		tools: body.tools?.map(tool => tool.function ?? tool),
	};
}

/** Verifies fresh instructions and exercises exact-family tool authorization through the provider. */
function earlierTools(body, run, id) {
	const instructions = instructionText(body);
	assert.ok(instructions.includes(run.previous));
	assert.ok(instructions.includes(fixture.manualTitle));
	assert.ok(instructions.includes(fixture.revisedSummary.summary));
	assert.ok(!instructions.includes(run.other));
	assert.ok(!instructions.includes(run.current));
	const names = body.tools.map(tool => tool.name);
	assert.ok(names.includes('conversations_search') && names.includes('conversation_read'));
	return [
		['conversations_search', { query: 'delivery', before: null }, 'search'],
		['conversation_read', { id: run.previous, before: null }, 'previous'],
		['conversation_read', { id: run.other, before: null }, 'outside'],
		['conversation_read', { id: run.current, before: null }, 'current'],
	].map(([name, args, purpose], index) => ({
		type: 'function_call', id: id + '_' + index, status: 'completed',
		call_id: 'call_history_' + purpose, name, arguments: JSON.stringify(args),
	}));
}

/** Accepts the provider's equivalent system instructions and system-message input forms. */
function instructionText(body) {
	const messages = Array.isArray(body.input) ? body.input.filter(item => ['system', 'developer'].includes(item.role)) : [];
	return [body.instructions, ...messages.map(item => typeof item.content === 'string' ? item.content : JSON.stringify(item.content))].join('\n');
}

/** Requests the selected guide, its reference and a guide outside the assistant's configuration. */
function openNotesSkills(id) {
	return [
		[skillFixture.skill, null, 'guide'],
		[skillFixture.skill, skillFixture.reference, 'reference'],
		[skillFixture.unlisted, null, 'unlisted'],
	].map(([name, file, suffix]) => ({
		type: 'function_call', id: id + '_skill_' + suffix, status: 'completed',
		call_id: 'call_skill_' + suffix, name: 'skill_open', arguments: JSON.stringify({ name, file }),
	}));
}

/** Checks both canonical file bytes and the denial returned by the real registered tool. */
function verifySkillOutputs(body) {
	const results = new Map(body.input.filter(item => item.type === 'function_call_output' && item.call_id?.startsWith('call_skill_'))
		.map(item => [item.call_id, typeof item.output === 'string' ? JSON.parse(item.output) : item.output]));
	assert.equal(results.size, 3);
	assert.deepEqual(results.get('call_skill_guide'), { name: skillFixture.skill, file: 'SKILL.md', content: skillFiles[0] });
	assert.deepEqual(results.get('call_skill_reference'), { name: skillFixture.skill, file: skillFixture.reference, content: skillFiles[1] });
	assert.deepEqual(results.get('call_skill_unlisted'), { error: `No skill is named "${skillFixture.unlisted}".` });
}

/** Checks that the provider receives previous text and only a generic denial for other ids. */
function verifyToolOutputs(body, run) {
	const saved = new Map(body.input.filter(item => item.type === 'function_call_output')
		.map(item => [item.call_id, typeof item.output === 'string' ? JSON.parse(item.output) : item.output]));
	assert.deepEqual(saved.get('call_history_search').conversations.map(item => item.id), [run.previous]);
	const previous = saved.get('call_history_previous');
	assert.equal(previous.id, run.previous);
	assert.equal(previous.title, fixture.manualTitle);
	assert.deepEqual(previous.messages.map(item => item.content), [
		fixture.first, fixture.firstReply, fixture.continuation, fixture.continuationReply,
	]);
	assert.equal(previous.older, null);
	for (const suffix of ['outside', 'current']) {
		assert.deepEqual(saved.get('call_history_' + suffix), { error: 'No earlier conversation has that id.' });
	}
}

/** Simulates external model calls while inspecting real requests from every edition. */
async function simulate(req, reply) {
	const [, edition] = req.url.split('/');
	const run = cases.get(edition);
	try {
		const chat = req.url === '/' + edition + '/v1/chat/completions';
		assert.ok(chat || req.url === '/' + edition + '/v1/responses');
		assert.equal(req.headers.authorization, 'Bearer past-conversation-fixture');
		let raw = '';
		for await (const chunk of req) {
			raw += chunk.toString();
			assert.ok(raw.length < 96_000);
		}
		const body = normalizedRequest(JSON.parse(raw), chat);
		const current = run.stage;
		const id = 'resp_past_' + ++run.id;
		if (body.text?.format?.name === 'conversation_summary') {
			run.summaries.push(current.name);
			assert.equal(body.store, false);
			assert.equal(body.max_output_tokens, 400);
			assert.ok(body.input.includes('user: ' + current.prompt));
			assert.ok(body.input.includes('assistant: ' + current.answer));
			assert.ok(!body.input.includes('call_history_'));
			assert.ok(!body.input.includes('call_skill_'));
			assert.ok(!body.tools?.some(tool => tool.name === 'skill_open'));
			if (!current.summary) {
				reply.writeHead(400, { 'Content-Type': 'application/json' })
					.end(JSON.stringify({ error: { code: 'invalid_request', message: 'Synthetic summary refusal' } }));
				return;
			}
			respond(reply, body, id, [message(id, JSON.stringify(current.summary))]);
			return;
		}
		run.turns.push(current.name);
		const instructions = instructionText(body);
		assert.ok(instructions.includes('# Earlier conversations'));
		const skillTool = body.tools?.find(tool => tool.name === 'skill_open');
		if (current.name === 'refused') {
			assert.equal(skillTool, undefined);
			assert.ok(!instructions.includes('# Skills'));
		} else {
			assert.ok(skillTool);
			assert.ok(instructions.includes('# Skills'));
			for (const name of skillFixture.skills) assert.ok(instructions.includes(`- ${name}:`));
			assert.ok(!instructions.includes(`- ${skillFixture.unlisted}:`));
			for (const file of skillFiles) assert.ok(!instructions.includes(file.trim()));
		}
		if (['seed', 'history'].includes(current.name) && !body.input.some(item => item.call_id === 'call_skill_guide' && item.type === 'function_call_output')) {
			const calls = openNotesSkills(id);
			if (current.name === 'history') calls.push(...earlierTools(body, run, id));
			respond(reply, body, id, calls, chat);
			return;
		}
		if (['seed', 'history'].includes(current.name)) verifySkillOutputs(body);
		if (current.name === 'history') verifyToolOutputs(body, run);
		respond(reply, body, id, [message(id, current.answer)], chat);
	} catch (error) {
		if (run) run.error = error;
		reply.writeHead(400, { 'Content-Type': 'application/json' })
			.end(JSON.stringify({ error: { code: 'invalid_request', message: 'Synthetic fixture rejected provider input' } }));
	}
}

/** Reads the saved display record independently of the conversation response. */
async function presentation(schema, table, id) {
	const [rows] = await admin.execute('SELECT title,summary,icon FROM ' + schema + '.' + table + ' WHERE id=?', [id]);
	assert.equal(rows.length, 1);
	return rows[0];
}

/** Creates a disposable Notes app and proves direct, queued and restarted history behavior. */
async function exercise(edition, provider, cert) {
	const schema = 'notes_past_' + randomBytes(6).toString('hex');
	const directory = resolve(root, edition.name);
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = decodeURIComponent(db.username) + ':' + decodeURIComponent(db.password) + '@tcp(127.0.0.1:' + (db.port || 3306) + ')/' + schema + '?parseTime=true';
	const endpoint = provider + '/' + edition.name + '/v1';
	const env = {
		...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.toString(),
		DB3_DATABASE_DSN: dsn, DB3_DEMO_DATABASE_URL: db.toString(), DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: String(port),
		DB3_NOTES_FILES: resolve(directory, 'files'), DB3_DEMO_AI_MODE: 'live', DB3_AI_CA_FILE: cert,
		OPENAI_API_KEY: 'past-conversation-fixture', OPENAI_BASE_URL: endpoint, OPENAI_MODEL: 'gpt-4.1-mini',
		DB3_AI_API_KEY: 'past-conversation-fixture', DB3_AI_MODEL: 'gpt-4.1-mini', DB3_AI_BASE_URL: endpoint,
		AI_PROVIDER_CHAIN: 'openai', AI_PROVIDER_DISABLED: '', AI_PROVIDER_OUTAGE: '', OPENAI_AGENTS_TRACING_DISABLED: 'true',
		DB3_NOTES_PAST_CONVERSATIONS: '3', DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_SUMMARY_PROVIDERS: '',
		DB3_NOTES_ASSISTANT_SKILLS: skillFixture.skills.join(','),
		DB3_NOTES_WEB_SEARCH_MAX_CALLS: '', DB3_NOTES_AI_OUTPUT_BUDGET: '', DB3_NOTES_EMBEDDING_MODEL: '',
		DB3_NOTES_IMAGE_MODEL: '', DB3_NOTES_COMPACT_AFTER_TOKENS: '', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_DISK: '',
		DB3_STORAGE_DISKS: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const run = { summaries: [], turns: [], id: 0 };
	cases.set(edition.name, run);
	const table = edition.name === 'TypeScript' ? 'ai_conversations' : edition.name === 'Go' ? 'db3_go_ai_conversations' : 'db3_ai_conversations';
	await mkdir(env.DB3_NOTES_FILES, { recursive: true });
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		const host = { ...edition, env };
		stop = await start(host);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
			name: 'Past conversations fixture', email: 'past@example.test', password: 'fixture-password-123',
		} });
		assert.ok(cookie);
		/** Uses the ordinary private Notes creation route. */
		const add = async (body) => '/api/notes/' + (await request(origin, '/api/notes', 201, { method: 'POST', cookie, body })).data.note.id;
		const note = (await add(fixture.note)) + '/conversation';
		const outside = (await add(fixture.outside)) + '/conversation';
		/** Sends a direct agent turn and checks that the original result survived summary work. */
		const send = async (path, stage, conversationId) => {
			run.stage = stage;
			const result = await request(origin, path, 200, { method: 'POST', cookie, body: { message: stage.prompt, conversationId } })
				.catch(error => { assert.ifError(run.error); throw error; });
			assert.ifError(run.error);
			assert.equal(result.data.text, stage.answer);
			return result.data.conversationId;
		};
		run.previous = await send(note, { name: 'seed', prompt: fixture.first, answer: fixture.firstReply, summary: fixture.firstSummary });
		assert.deepEqual(await presentation(schema, table, run.previous), {
			title: fixture.firstSummary.title, summary: fixture.firstSummary.summary, icon: '👩🏽‍💻',
		});
		await admin.execute('UPDATE ' + schema + '.' + table + ' SET title=? WHERE id=?', [fixture.manualTitle, run.previous]);
		await send(note, { name: 'continued', prompt: fixture.continuation, answer: fixture.continuationReply,
			summary: fixture.revisedSummary }, run.previous);
		assert.deepEqual(await presentation(schema, table, run.previous), {
			title: fixture.manualTitle, summary: fixture.revisedSummary.summary, icon: '👩🏽‍💻',
		});
		run.other = await send(outside, { name: 'outside', prompt: fixture.outsidePrompt, answer: fixture.outsideReply, summary: fixture.outsideSummary });
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		run.stage = { name: 'history', prompt: fixture.historyPrompt, answer: fixture.historyReply, summary: fixture.historySummary };
		const { data: queued } = await request(origin, note + '/queue', 202, { method: 'POST', cookie, body: { message: fixture.historyPrompt } });
		run.current = queued.conversationId;
		await runFile(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000 })
			.catch(error => { assert.ifError(run.error); throw error; });
		assert.ifError(run.error);
		const { data: finished } = await request(origin, note + '/' + queued.conversationId + '/runs/' + queued.requestId, 200, { cookie });
		assert.equal(finished.status, 'completed');
		assert.equal(finished.text, fixture.historyReply);
		assert.deepEqual(await presentation(schema, table, run.current), {
			title: fixture.historySummary.title, summary: fixture.historySummary.summary, icon: '🧭',
		});
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...host, env: { ...env, DB3_NOTES_ASSISTANT_SKILLS: '' } });
		const refused = await send(note, { name: 'refused', prompt: fixture.failedPrompt, answer: fixture.failedReply });
		assert.deepEqual(await presentation(schema, table, refused), { title: fixture.failedPrompt, summary: null, icon: null });
		const [[tracked]] = await admin.query('SELECT COUNT(*) AS count FROM ' + schema + '.' + table);
		assert.equal(Number(tracked.count), 4, 'Summary generation must not create independent conversation rows.');
		assert.deepEqual(run.summaries, ['seed', 'continued', 'outside', 'history', 'refused']);
		assert.deepEqual(run.turns, ['seed', 'seed', 'continued', 'outside', 'history', 'history', 'refused']);
		console.log(edition.name + ' Notes verified scoped earlier conversation tools and post-turn summaries');
		console.log(edition.name + ' Notes opened selected skills on demand in direct and queued turns.');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const cert = resolve(root, 'provider.pem');
	const key = resolve(root, 'provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://' + await listen(http(simulate));
	const secure = 'https://' + await listen(https({ key: await readFile(key), cert: await readFile(cert) }, simulate));
	const editions = notesAiRoles(resolve(goCheckout), resolve(rustCheckout), root);
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of editions) {
		await verifyCompatibilityCase('ai.saved-conversations.v1', edition.name, () => exercise(edition, edition.name === 'Go' ? secure : plain, cert));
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
