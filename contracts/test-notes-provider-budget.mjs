import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, notesAiRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || options.length === 1 && options[0] === '--legacy-hold'),
	'Supply the Go and Rust checkouts and optionally --legacy-hold.');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const legacyOnly = options.includes('--legacy-hold');
const caseId = legacyOnly ? 'ai.legacy-provider-holds.v1' : 'ai.provider-budget.v1';
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-provider-budget-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const previousRust = process.env.DB3_TEST_RUST_PREVIOUS_BUDGET_BINARY
	? resolve(process.env.DB3_TEST_RUST_PREVIOUS_BUDGET_BINARY) : undefined;
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-provider-budget-'));
const runs = new Map();
const servers = [];
const runFile = promisify(execFile);
const legacyRefusal = /only pending provider holds without a recorded deadline can be recovered/i;
let admin;

/** Opens a tracked provider listener for synthetic requests from the three Notes launchers. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Sends measured provider evidence in the protocol selected by the actual host adapter. */
function complete(reply, body, chat, step, sequence) {
	const id = `budget_fixture_${sequence}`;
	const text = step.text ?? fixture.summary;
	const tool = step.tool === true;
	const input = 10;
	const output = step.output;
	if (chat) {
		const message = tool ? { role: 'assistant', content: null, tool_calls: [
			{ id: 'budget_read_note', type: 'function', function: { name: 'read_saved_note', arguments: '{}' } },
		] } : { role: 'assistant', content: text };
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			id, model: body.model, choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
			usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
		}));
		return;
	}
	const item = tool
		? { id: `item_${id}`, type: 'function_call', name: 'read_saved_note', arguments: '{}', call_id: 'budget_read_note', status: 'completed' }
		: { id: `item_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const response = { id, object: 'response', created_at: 1, model: body.model, status: 'completed', output: [item], error: null,
		usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } };
	if (!body.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, output: [], usage: null, status: 'in_progress' } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Sees only the provider wire, checks the committed cap and can hold the first call open for the worker. */
async function simulate(req, reply) {
	const [, edition, provider, version, ...parts] = req.url.split('/');
	const run = runs.get(edition);
	try {
		assert.ok(run && version === 'v1' && req.method === 'POST');
		const step = run.next.shift();
		assert.ok(step, `Unexpected provider dispatch to ${provider}`);
		run.calls++;
		assert.equal(provider, step.provider ?? 'openai');
		assert.equal(req.headers.authorization, `Bearer notes-budget-fixture-${provider}`);
		let raw = '';
		for await (const chunk of req) {
			raw += chunk.toString();
			assert.ok(raw.length < 100_000);
		}
		const body = JSON.parse(raw);
		const path = parts.join('/');
		assert.ok(path === 'responses' || path === 'chat/completions');
		assert.equal(body.model, `budget-fixture-${provider}`);
		const cap = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
		if (step.abandoned) {
			assert.ok(Number.isInteger(cap) && cap > step.output && cap < fixture.abandoned.allowance);
		} else {
			assert.equal(cap, step.cap);
		}
		if (step.provider === 'openrouter' && !step.tool && !step.abandoned) {
			const toolOutput = (body.messages ?? body.input).find(item => item.type === 'function_call_output' || item.role === 'tool');
			assert.ok(JSON.stringify(toolOutput).includes(fixture.note.title), 'The accepted worker made a real, scoped tool turn.');
		}
		if (step.pause) {
			run.inFlight.resolve(cap);
			await run.continue.promise;
		}
		if (step.abandoned) {
			// The simulated provider completes the measured work after the killed process loses its stream.
			run.providerMeasurement.resolve(step.output);
			reply.destroy();
		} else if (step.unknown) {
			// A network failure after dispatch leaves no trustworthy measurement for this hold.
			req.socket.destroy();
		} else if (step.refused) {
			reply.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
				error: { code: 'invalid_request_error', message: 'Simulated provider refusal' },
				usage: { input_tokens: 10, output_tokens: step.output, total_tokens: 10 + step.output },
			}));
		} else {
			complete(reply, body, path === 'chat/completions', step, run.calls);
		}
	} catch (error) {
		if (run) run.error ??= error;
		reply.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid_budget_fixture' }));
	}
}

/** Reads the stored accounting evidence for one note. */
async function holdRows(schema, note) {
	const [rows] = await admin.query(`SELECT id,owner_id,provider,model,request_id,root_request_id,state,
		held_tokens,reported_tokens,provider_status,reconcile_after_ms,settled_at FROM ${schema}.notes_ai_output_holds
		WHERE note_id=? ORDER BY created_at,id`, [note]);
	return rows;
}

/** Verifies the reservation amount, measured usage and terminal state for each actual dispatch. */
async function checkHolds(schema, note, expected) {
	const rows = await holdRows(schema, note);
	assert.deepEqual(rows.map(row => [row.state, row.held_tokens, row.reported_tokens, row.provider_status]), expected);
	assert.ok(rows.every(row => row.owner_id === rows[0].owner_id && row.model === `budget-fixture-${row.provider}`));
	return rows;
}

/** Runs one separate queue worker while leaving the fake provider and web process available. */
async function work(edition, env) {
	try {
		await runFile(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 25_000, killSignal: 'SIGKILL' });
	} catch (error) {
		throw new Error(`${edition.name} Notes worker failed\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, { cause: error });
	}
}

/** Supplies the simulated provider's later measurement through the normal database-only console command. */
async function reconcile(edition, env, hold, output, legacy = false) {
	const cli = edition.console ?? { command: edition.command, args: [] };
	const command = legacy ? 'notes:provider-budget:recover-legacy' : 'notes:provider-budget:reconcile';
	return runFile(cli.command, [...cli.args, command, hold, String(output)],
		{ cwd: edition.cwd, env, timeout: 12_000, killSignal: 'SIGKILL' });
}

/** Queues a normal Notes turn and returns its public status path. */
async function enqueue(origin, cookie, path, key) {
	const { data } = await request(origin, path + '/conversation/queue', 202, {
		method: 'POST', cookie, idempotencyKey: key, body: { message: fixture.question },
	});
	return { ...data, path: `${path}/conversation/${data.conversationId}/runs/${data.requestId}` };
}

/** Makes the killed fixture worker's actual SQL delivery eligible for reclaim without waiting minutes. */
async function expireKilledDelivery(edition, schema, job) {
	const query = {
		TypeScript: `UPDATE ${schema}.jobs SET reserved_at=1 WHERE id=? AND reserved_at IS NOT NULL`,
		Go: `UPDATE ${schema}.db3_go_jobs SET lease_until=UTC_TIMESTAMP(6) WHERE id=? AND state='running'`,
		Rust: `UPDATE ${schema}.db3_queue_jobs SET lease_until_ms=0 WHERE id=? AND status='running'`,
	}[edition.name];
	const [result] = await admin.query(query, [job]);
	assert.equal(result.affectedRows, 1, 'The killed worker should still have its reserved delivery.');
}

/** Kills one yielded worker, recovers its hold using provider evidence and drives an actual reclaim. */
async function exerciseAbandonedHold(edition, env, schema, run, note, queued, origin, cookie, legacy = false) {
	run.inFlight = Promise.withResolvers();
	run.continue = Promise.withResolvers();
	run.providerMeasurement = Promise.withResolvers();
	run.next.push({ provider: 'openrouter', output: fixture.abandoned.outputTokens, abandoned: true, pause: true });
	const previousCalls = run.calls;
	let stopWorker;
	let pending;
	try {
		stopWorker = await start({
			...edition, name: edition.name + ' budget crash worker', args: edition.worker, env,
			ready: run.inFlight.promise,
		}, 12_000);
		const cap = await run.inFlight.promise;
		[pending] = await checkHolds(schema, note, [['pending', cap, null, null]]);
		assert.equal(pending.root_request_id, queued.requestId);
		assert.ok(Number(pending.reconcile_after_ms) > 0, 'The worker persisted a deadline before dispatch.');
		if (legacy) await assert.rejects(reconcile(edition, env, pending.id, 0, true), legacyRefusal);
		assert.equal((await stopWorker('SIGKILL')).signal, 'SIGKILL');
		stopWorker = undefined;
	} finally {
		try { await stopWorker?.('SIGKILL'); } finally { run.continue.resolve(); }
	}
	const measured = await bounded(run.providerMeasurement.promise, 5_000, edition.name + ' provider evidence');
	await checkHolds(schema, note, [['pending', pending.held_tokens, null, null]]);
	if (legacy) {
		// Reproduce the row an older producer could leave during a rolling schema expansion.
		const [result] = await admin.query(`UPDATE ${schema}.notes_ai_output_holds SET reconcile_after_ms=NULL
			WHERE id=? AND state='pending' AND reconcile_after_ms IS NOT NULL`, [pending.id]);
		assert.equal(result.affectedRows, 1);
		await assert.rejects(reconcile(edition, env, pending.id, measured), /only uncertain or expired pending provider holds/i);
		const [retained] = await checkHolds(schema, note, [['pending', pending.held_tokens, null, null]]);
		assert.equal(retained.reconcile_after_ms, null);
		const receipts = await Promise.all(Array.from({ length: 2 }, () => reconcile(edition, env, pending.id, measured, true)));
		for (const { stdout } of receipts) assert.deepEqual(JSON.parse(stdout), { holdId: pending.id, reportedTokens: measured });
		const [recovered] = await checkHolds(schema, note, [['recovered', pending.held_tokens, measured, null]]);
		await assert.rejects(reconcile(edition, env, pending.id, measured + 1, true), legacyRefusal);
		await reconcile(edition, env, pending.id, measured, true);
		const [repeated] = await checkHolds(schema, note, [['recovered', pending.held_tokens, measured, null]]);
		assert.equal(repeated.reconcile_after_ms, null);
		assert.ok(recovered.settled_at);
		assert.deepEqual(repeated.settled_at, recovered.settled_at);
	} else {
		const [[{ wait_ms: wait }]] = await admin.query(`SELECT GREATEST(0,reconcile_after_ms -
			FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))*1000)) AS wait_ms
			FROM ${schema}.notes_ai_output_holds WHERE id=?`, [pending.id]);
		await sleep(Number(wait) + 10);
		await reconcile(edition, env, pending.id, measured);
		await reconcile(edition, env, pending.id, measured);
		await assert.rejects(reconcile(edition, env, pending.id, measured + 1), /only uncertain or expired pending provider holds/i);
	}
	await checkHolds(schema, note, [['recovered', pending.held_tokens, measured, null]]);
	await expireKilledDelivery(edition, schema, queued.jobId);
	await work(edition, env);
	assert.ifError(run.error);
	assert.equal(run.calls, previousCalls + 1, 'A replacement worker replayed the paid request.');
	const { data: resumed } = await request(origin, queued.path, 200, { cookie });
	assert.equal(resumed.status, 'failed');
	assert.deepEqual(resumed.error, fixture.budgetDenial);
	return { pending, measured };
}

/** Verifies a new turn uses the remaining allowance after the earlier turn was fenced. */
async function verifyRecoveredAllowance(origin, cookie, schema, run, note, { pending, measured }) {
	const available = fixture.allowance - measured;
	run.next.push({ cap: available, output: fixture.abandoned.laterOutputTokens });
	await request(origin, `/api/notes/${note}/summarise`, 200, { method: 'POST', cookie });
	await checkHolds(schema, note, [
		['recovered', pending.held_tokens, measured, null],
		['settled', available, fixture.abandoned.laterOutputTokens, 200],
	]);
	assert.ifError(run.error);
	assert.deepEqual(run.next, []);
}

/** Drives the same owner-scoped Notes workflow, including separate process admission and restarts. */
async function exercise(edition, provider, cert) {
	const schema = 'notesbudget_' + randomBytes(6).toString('hex');
	const port = await availablePort();
	const origin = `http://127.0.0.1:${port}`;
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port})/${schema}?parseTime=true`;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.toString(),
		DB3_DEMO_DATABASE_URL: db.toString(), DB3_DATABASE_DSN: dsn, DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: String(port),
		DB3_NOTES_FILES: resolve(directory, 'files'), DB3_DEMO_AI_MODE: 'live',
		OPENAI_API_KEY: 'notes-budget-fixture-openai', OPENAI_BASE_URL: `${provider}/${edition.name}/openai/v1`, OPENAI_MODEL: 'budget-fixture-openai',
		DB3_AI_API_KEY: '', DB3_AI_MODEL: '', DB3_AI_BASE_URL: '', DB3_AI_CA_FILE: cert,
		OPENROUTER_API_KEY: 'notes-budget-fixture-openrouter', OPENROUTER_BASE_URL: `${provider}/${edition.name}/openrouter/v1`, OPENROUTER_MODEL: 'budget-fixture-openrouter',
		GROQ_API_KEY: '', XAI_API_KEY: '', DEEPSEEK_API_KEY: '',
		AI_PROVIDER_CHAIN: 'openai,openrouter', AI_PROVIDER_DISABLED: '', AI_PROVIDER_OUTAGE: '',
		DB3_NOTES_SUMMARY_PROVIDERS: '[{"provider":"openai"}]', DB3_NOTES_ASSISTANT_PROVIDERS: '[{"provider":"openrouter"},{"provider":"openai"}]',
		DB3_NOTES_AI_OUTPUT_BUDGET: String(fixture.allowance), DB3_NOTES_AI_PROVIDER_TIMEOUT_SECONDS: '',
		OPENAI_AGENTS_TRACING_DISABLED: 'true',
		AI_RATE_LIMITER_DISABLED: 'true', DB3_AI_RATE_LIMIT_SCOPE: '', DB3_NOTES_COMPACT_AFTER_TOKENS: '',
		DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', DB3_NOTES_EMBEDDING_MODEL: '', DB3_NOTES_IMAGE_MODEL: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const run = { next: [], calls: 0, inFlight: Promise.withResolvers(), continue: Promise.withResolvers() };
	runs.set(edition.name, run);
	await admin.query('CREATE DATABASE ' + schema);
	const host = { ...edition, env };
	const abandonedEnv = {
		...env,
		DB3_NOTES_AI_OUTPUT_BUDGET: String(fixture.abandoned.allowance),
		DB3_NOTES_AI_PROVIDER_TIMEOUT_SECONDS: String(legacyOnly ? fixture.abandoned.legacyWindowSeconds : fixture.abandoned.windowSeconds),
	};
	let stop;
	try {
		/** Creates a real account and keeps its private session for later requests after restart. */
		const signUp = async email => (await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Budget fixture owner', email, password: 'fixture-password-123' },
		})).cookie;
		/** Saves the note via its normal authenticated HTTP route. */
		const addNote = async session => (await request(origin, '/api/notes', 201, {
			method: 'POST', cookie: session, body: fixture.note,
		})).data.note.id;
		if (legacyOnly) {
			prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
			stop = await start({ ...host, env: abandonedEnv });
			const cookie = await signUp('notes-provider-budget@example.test');
			const note = await addNote(cookie);
			const queued = await enqueue(origin, cookie, `/api/notes/${note}`, 'budget-legacy-worker-crash');
			const recovered = await exerciseAbandonedHold(edition, abandonedEnv, schema, run, note, queued, origin, cookie, true);
			assert.equal((await stop()).code, 0);
			stop = await start(host);
			await verifyRecoveredAllowance(origin, cookie, schema, run, note, recovered);
			console.log(`${edition.name} recovered a hold with no deadline and prevented a replay after worker replacement.`);
			return;
		}
		let existing;
		if (edition.name === 'Rust' && previousRust) {
			prepare('Previous Rust Notes migrate', previousRust, ['--migrate'], edition.cwd, env);
			const [[before]] = await admin.query(`SELECT version FROM ${schema}.db3_apps WHERE owner='demo'`);
			assert.ok(['0.1.3', '0.1.4'].includes(before.version));
			const hasPreviousBudget = before.version === '0.1.4';
			stop = await start({ ...host, command: previousRust, env: {
				...env, DB3_DEMO_AI_MODE: hasPreviousBudget ? 'live' : 'simulated',
				DB3_AI_API_KEY: env.OPENAI_API_KEY, DB3_AI_BASE_URL: env.OPENAI_BASE_URL, DB3_AI_MODEL: env.OPENAI_MODEL,
				DB3_NOTES_SUMMARY_PROVIDERS: hasPreviousBudget ? env.DB3_NOTES_SUMMARY_PROVIDERS : '', DB3_NOTES_ASSISTANT_PROVIDERS: '',
			} });
			const cookie = await signUp('notes-provider-budget@example.test');
			existing = { cookie, note: await addNote(cookie), release: before.version };
			if (hasPreviousBudget) {
				existing.legacyNote = await addNote(cookie);
				run.next.push({ cap: fixture.allowance, output: fixture.summaryTokens });
				await request(origin, `/api/notes/${existing.legacyNote}/summarise`, 200, { method: 'POST', cookie });
				assert.ifError(run.error);
			}
		}
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		if (existing) {
			const [[expanded]] = await admin.query(`SELECT version FROM ${schema}.db3_apps WHERE owner='demo'`);
			assert.equal(expanded.version, '0.1.5');
			const { data } = await request(origin, `/api/notes/${existing.note}`, 200, { cookie: existing.cookie });
			assert.equal(data.note.body, fixture.note.body);
			assert.equal((await stop()).code, 0);
			stop = undefined;
		}
		stop = await start(host);
		const cookie = existing?.cookie ?? await signUp('notes-provider-budget@example.test');
		if (existing?.legacyNote) {
			const legacyState = ['settled', fixture.allowance, fixture.summaryTokens, 200];
			const [legacy] = await checkHolds(schema, existing.legacyNote, [legacyState]);
			assert.equal(legacy.reconcile_after_ms, null);
			const remaining = fixture.allowance - fixture.summaryTokens;
			run.next.push({ cap: remaining, output: fixture.afterReconcileTokens });
			await request(origin, `/api/notes/${existing.legacyNote}/summarise`, 200, { method: 'POST', cookie });
			await checkHolds(schema, existing.legacyNote, [legacyState, ['settled', remaining, fixture.afterReconcileTokens, 200]]);
			console.log('Rust Notes retained a previously settled hold and used its recorded usage after expansion.');
		}
		const initialCalls = run.calls;
		const other = await signUp('notes-provider-budget-other@example.test');
		const note = existing?.note ?? await addNote(cookie);
		const notePath = `/api/notes/${note}`;
		const expected = [];

		run.next.push({ cap: fixture.caps.first, output: fixture.summaryTokens, pause: true });
		const first = request(origin, notePath + '/summarise', 200, { method: 'POST', cookie });
		first.catch(() => {});
		try {
			await bounded(run.inFlight.promise, 6_000, edition.name + ' initial provider request');
			const [pending] = await checkHolds(schema, note, [['pending', fixture.caps.first, null, null]]);
			await assert.rejects(reconcile(edition, env, pending.id, 0), /only uncertain or expired pending provider holds/i);
			await request(origin, notePath + '/summarise', 404, { method: 'POST', cookie: other });
			const denied = await enqueue(origin, cookie, notePath, 'budget-held-on-web');
			await work(edition, env);
			const refused = (await request(origin, denied.path, 200, { cookie })).data;
			assert.equal(refused.status, 'failed');
			assert.deepEqual(refused.error, fixture.budgetDenial);
			assert.equal(run.calls - initialCalls, 1);
			assert.ifError(run.error);
			await checkHolds(schema, note, [['pending', fixture.caps.first, null, null]]);
		} finally {
			run.continue.resolve();
		}
		const { data: summary } = await first;
		assert.equal(summary.text, fixture.summary);
		expected.push(['settled', fixture.caps.first, fixture.summaryTokens, 200]);
		const [settled] = await checkHolds(schema, note, expected);
		assert.equal(settled.root_request_id, summary.aiRequestId);
		assert.ok(settled.request_id);

		assert.equal((await stop()).code, 0);
		stop = await start(host);
		const allowed = await enqueue(origin, cookie, notePath, 'budget-released-after-measurement');
		run.next.push(
			{ provider: 'openrouter', cap: fixture.caps.tool, output: fixture.toolTokens, tool: true },
			{ provider: 'openrouter', cap: fixture.caps.answer, output: fixture.answerTokens, text: fixture.answer },
		);
		await work(edition, env);
		assert.ifError(run.error);
		assert.equal((await request(origin, allowed.path, 200, { cookie })).data.text, fixture.answer);
		expected.push(['settled', fixture.caps.tool, fixture.toolTokens, 200], ['settled', fixture.caps.answer, fixture.answerTokens, 200]);
		const used = await checkHolds(schema, note, expected);
		assert.ok(used.slice(1).every(row => row.provider === 'openrouter' && row.root_request_id === allowed.requestId && row.request_id));

		run.next.push({ cap: fixture.caps.refused, output: fixture.refusedTokens, refused: true });
		await request(origin, notePath + '/summarise', 502, { method: 'POST', cookie });
		expected.push(['settled', fixture.caps.refused, fixture.refusedTokens, 400]);
		await checkHolds(schema, note, expected);
		run.next.push({ cap: fixture.caps.unknown, unknown: true });
		await request(origin, notePath + '/summarise', 502, { method: 'POST', cookie });
		expected.push(['uncertain', fixture.caps.unknown, null, null]);
		const uncertain = (await checkHolds(schema, note, expected)).at(-1);

		assert.equal((await stop()).code, 0);
		stop = await start(host);
		const rejected = (await request(origin, notePath + '/summarise', 429, { method: 'POST', cookie })).data;
		assert.deepEqual(rejected, fixture.budgetDenial);
		assert.equal(run.calls - initialCalls, 5);
		await checkHolds(schema, note, expected);
		await reconcile(edition, env, uncertain.id, fixture.reconciledTokens);
		await reconcile(edition, env, uncertain.id, fixture.reconciledTokens);
		await assert.rejects(reconcile(edition, env, uncertain.id, fixture.reconciledTokens + 1), /only uncertain or expired pending provider holds/i);
		expected[expected.length - 1] = ['settled', fixture.caps.unknown, fixture.reconciledTokens, null];
		await checkHolds(schema, note, expected);
		run.next.push({ cap: fixture.caps.afterReconcile, output: fixture.afterReconcileTokens });
		await request(origin, notePath + '/summarise', 200, { method: 'POST', cookie });
		expected.push(['settled', fixture.caps.afterReconcile, fixture.afterReconcileTokens, 200]);
		await checkHolds(schema, note, expected);

		const independent = await addNote(other);
		run.next.push({ cap: fixture.caps.fresh, output: fixture.summaryTokens });
		await request(origin, `/api/notes/${independent}/summarise`, 200, { method: 'POST', cookie: other, body: { saveAiResponse: false } });
		assert.ifError(run.error);
		assert.deepEqual(run.next, []);
		const [separate] = await checkHolds(schema, independent, [['settled', fixture.caps.fresh, fixture.summaryTokens, 200]]);
		assert.notEqual(settled.owner_id, separate.owner_id);
		assert.equal((await stop()).code, 0);
		stop = await start({ ...host, env: abandonedEnv });
		const abandonedNote = await addNote(cookie);
		const queued = await enqueue(origin, cookie, `/api/notes/${abandonedNote}`, 'budget-worker-crash');
		const recovered = await exerciseAbandonedHold(edition, abandonedEnv, schema, run, abandonedNote, queued, origin, cookie);
		assert.equal((await stop()).code, 0);
		stop = await start(host);
		await verifyRecoveredAllowance(origin, cookie, schema, run, abandonedNote, recovered);
		console.log(`${edition.name} Notes enforced durable holds across web and workers and reconciled provider evidence after restart.`);
		console.log(`${edition.name} Notes recovered a killed worker's hold and fenced its reclaimed delivery.`);
		if (existing) console.log(`Rust Notes expanded from ${existing.release} with the previous web process online and reused the saved note and session.`);
	} finally {
		run.continue.resolve();
		runs.delete(edition.name);
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	const cert = resolve(root, 'provider.pem');
	const key = resolve(root, 'provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(simulate));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(cert) }, simulate));
	const editions = notesAiRoles(go, rust, root);
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
		password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of editions) {
		if (edition.name === 'TypeScript') edition.console = { command: 'npm', args: ['--silent', 'run', 'db3', '--'] };
		await verifyCompatibilityCase(caseId, edition.name,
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
