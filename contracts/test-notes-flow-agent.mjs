import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loopbackCertificates } from './loopback-tls.mjs';
import { withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust, 'Pass both native Notes projects.');
const fixture = JSON.parse(await readFile(new URL('./fixtures/notes-flow-agent-v1.json', import.meta.url), 'utf8'));
const example = 'db3/flows/note-triage.flow.json';
const reference = JSON.parse(await readFile(join(typescriptNotesProject().cwd, example), 'utf8'));
const exec = promisify(execFile);
const design = '/api/workflow-designer/flows';
const runs = '/api/workflow-designer/runs';
const key = 'workflow-agent-fixture-key';
const editions = {
	TypeScript: {
		role: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', queue: 'flows',
		users: 'users', conversations: 'ai_conversations', jobs: 'jobs', due: 'available_at=0',
	},
	Go: {
		role: ['-role=web'], ready: 'db3 Go Notes ready at', queue: 'notes-workflows',
		users: 'db3_go_users', conversations: 'db3_go_ai_conversations', jobs: 'db3_go_jobs', due: 'available_at=UTC_TIMESTAMP(6)',
	},
	Rust: {
		role: ['--web'], ready: 'db3 Rust demo ready at', queue: 'notes-workflows',
		users: 'users', conversations: 'db3_ai_conversations', jobs: 'db3_queue_jobs', due: 'available_at_ms=0',
	},
};

/** Starts loopback providers that only accept the fixture's queued expectations. */
async function simulateProvider() {
	const directory = await mkdtemp(join(tmpdir(), 'db3-flow-agent-provider-'));
	const servers = [];
	let sequence = 0;
	const waiting = [];
	const failures = [];
	/** Closes only the fixture listeners and removes their temporary TLS files. */
	async function close() {
		try {
			await Promise.all(servers.filter(server => server.listening).map(server => new Promise((resolve, reject) => {
				server.close(error => error ? reject(error) : resolve());
				server.closeAllConnections();
			})));
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
	/** Validates and completes one physical simulated provider request. */
	async function handle(incoming, outgoing) {
		try {
			assert.equal(incoming.method, 'POST');
			assert.equal(incoming.headers.authorization, 'Bearer ' + key);
			const call = waiting.shift();
			assert.ok(call, 'The workflow made an unexpected provider call.');
			const chat = call.edition === 'Go';
			assert.equal(incoming.url, `/${call.edition}/v1/${chat ? 'chat/completions' : 'responses'}`);
			const chunks = [];
			let bytes = 0;
			for await (const chunk of incoming) {
				bytes += chunk.length;
				assert.ok(bytes <= 64 * 1024);
				chunks.push(chunk);
			}
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			verifyProviderInput(body, chat, call);
			sendProviderReply(outgoing, body.stream, chat, call, ++sequence);
		} catch (error) {
			failures.push(error);
			if (!outgoing.headersSent) outgoing.writeHead(400, { 'Content-Type': 'application/json' });
			outgoing.end(JSON.stringify({ error: { message: 'Unexpected fixture request.' } }));
		}
	}
	/** Binds one provider transport to the IPv4 loopback interface. */
	async function listen(server, scheme) {
		servers.push(server);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		return scheme + '://127.0.0.1:' + server.address().port;
	}
	try {
		const { key: privateKey, leaf, ca } = loopbackCertificates(directory, '127.0.0.1', 'db3 workflow agent test CA');
		const plain = await listen(createHttp(handle), 'http');
		const secure = await listen(createHttps({ key: await readFile(privateKey), cert: await readFile(leaf) }, handle), 'https');
		return { plain, secure, ca, waiting, failures, close };
	} catch (error) {
		await close();
		throw error;
	}
}

/** Checks the actual provider payload, including the retained schema after a real tool turn. */
function verifyProviderInput(body, chat, call) {
	assert.equal(body.model, fixture.model);
	const input = chat ? body.messages : body.input;
	const instructions = chat ? input.find(item => item.role === 'system')?.content : body.instructions;
	assert.match(instructions, new RegExp('Respond in ' + fixture.language));
	assert.ok(JSON.stringify(input).includes(fixture.note), 'The user prompt must use the run input.');
	assert.deepEqual(body.tools.map(tool => (chat ? tool.function : tool).name), [fixture.tool]);
	const format = chat ? body.response_format?.json_schema : body.text?.format;
	if (call.structured) {
		assert.equal((chat ? body.response_format : format)?.type, 'json_schema');
		assert.equal(format.name, 'flow_step_answer');
		assert.equal(format.strict, true);
		assert.deepEqual(format.schema.properties, {
			category: { type: 'string', enum: ['follow-up', 'reference'] },
			reason: { type: 'string' }, words: { type: 'number' }, urgent: { type: 'boolean' },
		});
		assert.deepEqual([...format.schema.required].sort(), ['category', 'reason', 'urgent', 'words']);
		assert.equal(format.schema.additionalProperties, false);
	} else {
		assert.equal(format, undefined);
	}
	if (call.afterTool) {
		const item = input.find(item => chat ? item.role === 'tool' : item.type === 'function_call_output');
		assert.ok(item, 'The registered Notes tool did not complete.');
		const value = chat ? item.content : item.output;
		assert.deepEqual(typeof value === 'string' ? JSON.parse(value) : value, fixture.toolResult);
	}
}

/** Returns the fixture reply using the transport selected by the actual agent. */
function sendProviderReply(response, streaming, chat, call, number) {
	const text = call.structured ? JSON.stringify(call.answer ?? null) : call.answer;
	const id = 'response_workflow_' + number;
	const argumentsJSON = JSON.stringify({ text: fixture.note });
	const toolCall = { id: 'call_notes_workflow', type: 'function', function: { name: fixture.tool, arguments: argumentsJSON } };
	const usage = {
		input_tokens: fixture.usage.input, output_tokens: fixture.usage.output, total_tokens: fixture.usage.input + fixture.usage.output,
		input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
	};
	const chatUsage = {
		prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
		prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 },
	};
	if (chat) {
		const message = call.tool ? { role: 'assistant', content: '', tool_calls: [toolCall] } : { role: 'assistant', content: text };
		const finish = call.tool ? 'tool_calls' : 'stop';
		if (!streaming) {
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify({ id, model: fixture.model, choices: [{ message, finish_reason: finish }], usage: chatUsage }));
			return;
		}
		response.writeHead(200, { 'Content-Type': 'text/event-stream' });
		const delta = call.tool ? { role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] } : message;
		response.write(`data: ${JSON.stringify({ id, model: fixture.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
		response.end(`data: ${JSON.stringify({ id, model: fixture.model, choices: [], usage: chatUsage })}\n\ndata: [DONE]\n\n`);
		return;
	}
	const item = call.tool
		? { type: 'function_call', id: 'fc_' + number, call_id: toolCall.id, name: fixture.tool, arguments: argumentsJSON, status: 'completed' }
		: { type: 'message', id: 'msg_' + number, role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text, annotations: [] }] };
	const result = { id, object: 'response', created_at: 1, model: fixture.model, status: 'completed', output: [item], usage };
	if (!streaming) {
		response.writeHead(200, { 'Content-Type': 'application/json' });
		response.end(JSON.stringify(result));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...result, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item },
		...(!call.tool ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text }] : []),
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response: result },
	];
	response.writeHead(200, { 'Content-Type': 'text/event-stream' });
	response.end(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Uses the normal web and separate worker roles against one edition's disposable database. */
async function verifyEdition({ edition, root, schema, admin, env: base }, provider) {
	const layout = editions[edition.name];
	const referenceFile = JSON.parse(await readFile(join(edition.cwd, example), 'utf8'));
	assert.deepEqual(referenceFile, reference, 'The runnable Notes example has drifted.');
	const directory = join(root, schema);
	const source = join(directory, 'flows');
	await mkdir(source, { recursive: true });
	await writeFile(join(source, 'note-triage.flow.json'), JSON.stringify(referenceFile));
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const providerURL = (edition.name === 'Go' ? provider.secure : provider.plain) + '/' + edition.name + '/v1';
	const env = {
		...base, APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: join(directory, 'files'),
		DB3_NOTES_FLOW_FILE: source, DB3_NOTES_WORKFLOW_WEBHOOKS: '1', APPS_MANAGE_ONLINE: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_URL: '',
		DB3_GO_AI_MODE: '', DB3_DEMO_AI_MODE: 'live', AI_PROVIDER_CHAIN: 'openai', AI_PROVIDER_DISABLED: '',
		DB3_AI_BASE_URL: providerURL, OPENAI_BASE_URL: providerURL, DB3_AI_CA_FILE: edition.name === 'Go' ? provider.ca : '',
		DB3_AI_API_KEY: key, OPENAI_API_KEY: key, DB3_AI_MODEL: fixture.model, OPENAI_MODEL: fixture.model,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		DB3_NOTES_AI_CREDITS: '', DB3_NOTES_AGENT_ATTENTION: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '',
		NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
	};
	prepare(edition.name + ' workflow agent migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, env);
	let stop;
	try {
		stop = await start({ ...edition, env, args: layout.role, ready: layout.ready });
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { email: 'workflow-reviewer@example.test', name: 'Workflow reviewer',
				password: 'disposable-workflow-agent-password' },
		});
		const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
		const [verified] = await admin.query('UPDATE ??.?? SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?', [schema, layout.users, user.id]);
		assert.equal(verified.affectedRows, 1);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		const settings = { ...env, APP_ADMIN_USER_ID: user.id, APP_ADMIN_EMAIL: user.email };
		stop = await start({ ...edition, env: settings, args: layout.role, ready: layout.ready });
		const view = { origin, cookie, edition, settings, schema, admin, layout, provider };
		await verifyRuns(view, user.id);
	} finally {
		if (stop) assert.equal((await stop()).code, 0);
	}
}

/** Processes one durable delivery in a fresh worker, checking the exact physical provider calls. */
async function takeOne(view, id, calls = []) {
	assert.deepEqual(view.provider.waiting, []);
	view.provider.waiting.push(...calls.map(call => ({ edition: view.edition.name, ...call })));
	const { edition, layout, settings } = view;
	const entry = edition.name === 'TypeScript' ? ['--import', 'tsx', 'server/queue.ts'] : edition.prefix;
	const { stdout, stderr } = await exec(edition.command, [...entry, 'queue:work', '--once', `--queue=${layout.queue}`], {
		cwd: edition.cwd, env: settings, timeout: 30_000,
	});
	assert.deepEqual(view.provider.failures, []);
	if (view.provider.waiting.length) {
		const { steps: [step] } = await details(view, id);
		assert.fail(`${edition.name} worker missed ${view.provider.waiting.length} provider calls. ${step?.error?.message ?? ''}\n${stdout}${stderr}`);
	}
}

/** Admits an actual workflow run using the authorized editor API. */
async function startRun({ origin, cookie }, flowID, input) {
	const { data } = await request(origin, `${design}/${flowID}/runs`, 202, { cookie, method: 'POST', body: { input } });
	assert.equal(data.run.status, 'queued');
	return data.run.id;
}

/** Reads one committed timeline using the ordinary Notes run details route. */
async function details({ origin, cookie }, id) {
	return (await request(origin, `${runs}/${id}`, 200, { cookie })).data;
}

/** Asserts that the recorded log links the real conversation owned by this workflow. */
async function verifyAnswerLog(view, history, count) {
	const step = history.steps.find(step => step.blockId === 'classify');
	const logs = history.events.filter(event => event.type === 'step.log');
	assert.equal(logs.length, count);
	for (const log of logs) {
		assert.equal(log.level, 'info');
		assert.equal(log.stepRun, step.id);
		assert.equal(log.message, 'note-review answered.');
		assert.match(log.data.conversationId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
		assert.ok(Number.isFinite(log.data.costUSD) && log.data.costUSD > 0, 'Priced model use must be linked to the workflow step.');
		const [conversations] = await view.admin.query(
			'SELECT user_id,scope_id,agent FROM ??.?? WHERE id=?',
			[view.schema, view.layout.conversations, log.data.conversationId],
		);
		assert.equal(conversations.length, 1);
		assert.equal(String(conversations[0].scope_id), history.run.id);
		assert.equal(String(conversations[0].user_id ?? ''), '', 'A workflow field cannot become the conversation user.');
		assert.equal(String(conversations[0].agent), 'note-review');
	}
	assert.equal(new Set(logs.map(log => log.data.conversationId)).size, count);
}

/** Exercises real schema validation, tool continuation, both edges and bounded recovery. */
async function verifyRuns(view, forgedUser) {
	const { origin, cookie, admin, schema, layout } = view;
	const catalogue = (await request(origin, design, 200, { cookie })).data;
	const block = catalogue.blocks.find(candidate => candidate.type === 'agent.run');
	assert.deepEqual(Object.keys(block.config).sort(), ['agent', 'context', 'exitOn', 'returns']);
	assert.equal(block.inputs.message.required, true);
	const accepted = (await request(origin, `${design}/${reference.id}`, 200, { cookie })).data;
	const invalid = structuredClone(accepted.definition);
	invalid.steps.classify.config.exitOn = 'reason';
	await request(origin, `${design}/${reference.id}`, 422, { cookie, method: 'PUT',
		body: { definition: invalid, expectedRevision: accepted.revision } });
	for (const [answer, expectedBranch, useTool] of [
		[fixture.followUp, 'follow-up', true], [fixture.reference, 'reference', false],
	]) {
		const id = await startRun(view, reference.id, { note: fixture.note, language: fixture.language });
		const calls = [{ structured: true, answer, afterTool: useTool }];
		if (useTool) calls.unshift({ structured: true, tool: true });
		await takeOne(view, id, calls);
		await takeOne(view, id);
		const history = await details(view, id);
		assert.equal(history.run.status, 'completed');
		assert.equal(history.run.definitionRevision, accepted.revision);
		assert.deepEqual(history.run.output, { ...answer, result: (useTool ? 'Follow up: ' : 'Reference: ') + answer.reason });
		assert.deepEqual(history.steps.map(step => [step.blockId, step.status]), [
			['classify', 'completed'], ['follow-up', useTool ? 'completed' : 'skipped'],
			['reference', useTool ? 'skipped' : 'completed'], ['review', 'skipped'],
		]);
		assert.equal(history.steps[0].exit, expectedBranch);
		const kinds = history.events.map(event => event.type);
		assert.ok(kinds.indexOf('step.started') < kinds.indexOf('step.log'));
		assert.ok(kinds.indexOf('step.log') < kinds.indexOf('step.completed'));
		await verifyAnswerLog(view, history, 1);
	}

	const plain = structuredClone(reference);
	plain.id = '01JD7V0Q8M4V7K9R2S6T3W5X5B';
	plain.name = 'note-agent-plain';
	plain.outputs = { text: { type: 'string', value: '{{classify.text}}' } };
	const { agent, message } = reference.steps.classify.config;
	plain.steps = { classify: { type: 'agent.run', config: { agent, message, context: {
		language: '{{input.language}}', user: forgedUser, scope: 'outside-workflow', conversationId: forgedUser,
		parentAiRequestId: forgedUser, flowRunId: 'caller-supplied',
	} } } };
	plain.edges = [['input', 'classify']];
	await request(origin, `${design}/${plain.id}`, 200, { cookie, method: 'PUT', body: { definition: plain, expectedRevision: null } });
	const plainRun = await startRun(view, plain.id, { note: fixture.note, language: fixture.language });
	await takeOne(view, plainRun, [{ structured: false, answer: fixture.plain }]);
	const text = await details(view, plainRun);
	assert.equal(text.run.status, 'completed');
	assert.deepEqual(text.run.output, { text: fixture.plain });
	await verifyAnswerLog(view, text, 1);

	const retryRun = await startRun(view, reference.id, { note: fixture.note, language: fixture.language });
	for (let attempt = 1; attempt <= 3; attempt++) {
		await takeOne(view, retryRun, [{ structured: true, answer: fixture.invalid }]);
		const history = await details(view, retryRun);
		const step = history.steps[0];
		assert.equal(step.attempt, attempt);
		if (attempt < 3) {
			assert.equal(step.status, 'queued');
			assert.equal(history.events.filter(event => event.type === 'step.retrying').length, attempt);
			const [released] = await admin.query(`UPDATE ??.?? SET ${layout.due} WHERE id=?`, [schema, layout.jobs, step.queueJobId]);
			assert.equal(released.affectedRows, 1, 'Only the current disposable retry may be made due.');
		} else {
			assert.equal(step.status, 'failed');
			assert.equal(step.exit, 'error');
			assert.ok(step.error.message);
			assert.equal(step.output.category, undefined);
			assert.ok(!step.error.message.includes(fixture.invalid.category));
			await verifyAnswerLog(view, history, 3);
		}
	}
	await takeOne(view, retryRun);
	const recovered = await details(view, retryRun);
	assert.equal(recovered.run.status, 'completed');
	assert.deepEqual(recovered.run.output, { category: null, reason: null, words: null, urgent: null, result: 'Needs manual review' });
}

const provider = await simulateProvider();
try {
	await withNotesBilling(go, rust, resources => verifyCompatibilityCase('workflows.agent-run-block.v1', resources.edition.name,
		() => verifyEdition(resources, provider)), { migrate: false });
} finally {
	await provider.close();
}
