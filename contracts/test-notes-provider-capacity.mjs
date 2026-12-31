import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { availablePort, bounded, notesAiRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-provider-capacity-v1.json', import.meta.url), 'utf8'));
const { png, imageUsage } = JSON.parse(await readFile(new URL('fixtures/notes-generation-v1.json', import.meta.url), 'utf8'));
const latestReset = Math.max(...fixture.resetAfterDimensionMs);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-provider-capacity-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const runFile = promisify(execFile);
const servers = [];
const states = new Map();
let admin;

/** Sends the configured synthetic Responses receipt in JSON or the normal provider stream. */
function complete(reply, body, message, headers, id) {
	const item = { type: 'message', id: `item_${id}`, role: 'assistant', status: 'completed',
		content: [{ type: 'output_text', text: message, annotations: [] }] };
	const response = { id: `capacity_${id}`, object: 'response', created_at: 1, model: fixture.model,
		status: 'completed', output: [item], error: null, usage: fixture.usage };
	if (!body.stream) {
		reply.writeHead(200, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
	reply.end(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Holds the first request before headers and records exactly when the model was subsequently contacted. */
async function model(req, reply) {
	const [, edition, version, ...segments] = req.url.split('/');
	const operation = segments.join('/');
	const state = states.get(edition);
	try {
		assert.ok(state && version === 'v1' && req.method === 'POST');
		assert.equal(req.headers.authorization, 'Bearer notes-capacity-fixture');
		let raw = '';
		for await (const chunk of req) {
			raw += chunk.toString();
			assert.ok(raw.length < 64_000);
		}
		const body = JSON.parse(raw);
		if (operation === 'images/generations') {
			assert.equal(body.model, fixture.image.model);
			assert.ok(body.prompt.includes(fixture.note.title));
			state.imageCalls++;
			assert.ok(state.imageCalls <= fixture.image.requests, 'The local rate limit should bound image dispatch.');
			if (state.imageCalls === 2) {
				state.imageObserved = Date.now();
				reply.writeHead(422, { ...fixture.image.headers, ...fixture.ignoredHeaders, 'Content-Type': 'application/json' })
					.end(JSON.stringify({ error: { code: 'invalid_request', message: 'Synthetic capacity observation' } }));
				return;
			}
			reply.writeHead(200, { 'Content-Type': 'application/json' })
				.end(JSON.stringify({ created: 1, data: [{ b64_json: png }], usage: imageUsage }));
			return;
		}
		assert.equal(operation, 'responses');
		assert.equal(body.model, fixture.model);
		const conversation = JSON.stringify(body.input);
		state.calls.push(Date.now());
		if (state.calls.length === 1) {
			assert.ok(conversation.includes(fixture.first.message));
			state.started.resolve();
			await state.release.promise;
			state.observed = Date.now();
			complete(reply, body, fixture.first.reply, { ...fixture.headers, ...fixture.ignoredHeaders }, 1);
			return;
		}
		assert.equal(state.calls.length, 2);
		assert.ok(conversation.includes(fixture.second.message));
		complete(reply, body, fixture.second.reply, {}, 2);
	} catch (error) {
		if (state) state.error = error;
		reply.writeHead(500).end();
	}
}

/** Selects only stored per-attempt evidence. Aggregate runs and local deferrals have no snapshot. */
async function snapshots(edition, schema, image) {
	const table = edition === 'TypeScript' ? 'ai_requests' : edition === 'Rust' ? 'db3_ai_requests'
		: image ? 'db3_go_ai_requests' : 'db3_go_ai_provider_attempts';
	const kinds = edition === 'Go' ? image ? 'direct_operation' : null : 'operation';
	const byOperation = kinds ? ` AND ${kinds} ${image ? '=' : '<>'} 'images.generate'` : '';
	const [rows] = await admin.query(`SELECT status,CAST(rate_limit_snapshot AS CHAR) AS snapshot FROM ${schema}.${table}
		WHERE rate_limit_snapshot IS NOT NULL${byOperation}`);
	return rows.map(row => ({ status: row.status, snapshot: JSON.parse(row.snapshot) }));
}

/** Compares allowed headers, the shared JSON projection and absolute resets without fixing the wall clock. */
function verifySnapshot(snapshot, headers, resetAfterDimensionMs, observed) {
	const date = Date.parse(snapshot.observedAt);
	assert.ok(Math.abs(date - observed) < 1_500, 'The snapshot should record the receipt time.');
	const expected = { headers, observedAt: new Date(date).toISOString() };
	const names = [['requests', 'Requests', 'requests'], ['tokens', 'Tokens', 'tokens'], ['project-tokens', 'ProjectTokens', 'projectTokens']];
	for (const [index, [wire, field, reset]] of names.entries()) {
		for (const [name, key] of [['limit', 'limit'], ['remaining', 'remaining']]) {
			const value = headers[`x-ratelimit-${name}-${wire}`];
			expected[key + field] = value === undefined ? null : Number(value);
		}
		const delay = resetAfterDimensionMs[index];
		expected[reset + 'ResetAfterMs'] = delay;
		expected[reset + 'ResetAt'] = delay === null ? null : new Date(date + delay).toISOString();
	}
	assert.deepEqual(snapshot, expected);
}

/** Reads the two image fallback dimensions while the unrelated Responses bucket stays in the same database. */
async function imageCapacity(edition, schema) {
	if (edition === 'TypeScript') {
		const [[row]] = await admin.query(`SELECT limit_requests,remaining_requests,limit_tokens,remaining_tokens
			FROM ${schema}.ai_rate_limit_buckets WHERE provider='openai' AND endpoint='images' AND limit_key=?`, [fixture.image.model]);
		assert.ok(row);
		return Object.values(row).map(Number);
	}
	const [rows] = await admin.query(`SELECT capacity FROM ${schema}.db3_ai_provider_windows WHERE capacity IS NOT NULL`);
	const [requests, tokens] = rows.map(row => JSON.parse(row.capacity))
		.find(([window]) => window.defaultSource === 'openai:gpt-image-2:tier-1');
	return [requests.limit, requests.remaining, tokens.limit, tokens.remaining].map(Number);
}

/** Uses the existing Notes illustration route to exhaust the local budget and inspect failed-response evidence. */
async function verifyImageDefaults(edition, schema, origin, cookie, note, state) {
	const settings = fixture.image;
	const path = `/api/notes/${note}/illustration`;
	const post = { method: 'POST', cookie };
	await request(origin, path, 201, post);
	const [limit, remaining, tokens, tokenBalance] = await imageCapacity(edition, schema);
	assert.equal(limit, settings.requests);
	assert.equal(remaining, settings.requests - 1);
	assert.equal(tokens, settings.tokens);
	assert.ok(tokenBalance < tokens && tokenBalance > tokens - 100, 'The estimated prompt draws from the default token capacity.');
	assert.deepEqual(await snapshots(edition, schema, true), []);

	await request(origin, path, 502, post);
	assert.deepEqual(await imageCapacity(edition, schema), [limit, limit - 2, 120_000, 119_990]);
	const records = await snapshots(edition, schema, true);
	assert.equal(records.length, 1);
	assert.equal(records[0].status, 'failed');
	verifySnapshot(records[0].snapshot, settings.headers, settings.resetAfterDimensionMs, state.imageObserved);

	for (let index = 2; index < settings.requests; index++) {
		await request(origin, path, 201, post);
	}
	await request(origin, path, 429, post);
	const [finalLimit, finalBalance] = await imageCapacity(edition, schema);
	assert.equal(finalLimit, settings.requests);
	assert.equal(finalBalance, 0);
	assert.equal(state.imageCalls, settings.requests);
	assert.deepEqual(await snapshots(edition, schema, true), records);
}

/** Opens a test-only provider listener and tracks it for cleanup on success or failure. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Reads each edition's own queue clock in epoch milliseconds. */
async function queuedJob(edition, schema, jobId) {
	const [rows] = await admin.query(`SELECT attempts, ${edition.available} AS available FROM ${schema}.${edition.jobs} WHERE id=?`, [jobId]);
	assert.equal(rows.length, 1, `${edition.name} should retain the deferred delivery.`);
	return { attempts: Number(rows[0].attempts), available: Number(rows[0].available) };
}

/** Verifies the saved capacity in all three dimensions before replacing the worker. */
async function verifyObservation(edition, schema, observed) {
	const dimensions = ['requests', 'tokens', 'project-tokens'];
	let capacity;
	if (edition.name === 'TypeScript') {
		const fields = dimensions.map(dimension => dimension.replace('-', '_'));
		const columns = fields.flatMap(field => [`limit_${field}`, `remaining_${field}`, `UNIX_TIMESTAMP(${field}_reset_at)*1000 AS reset_${field}`]);
		const [rows] = await admin.query(`SELECT ${columns.join(',')} FROM ${schema}.ai_rate_limit_buckets WHERE remaining_requests=0`);
		assert.equal(rows.length, 1);
		capacity = fields.map(field => ({ limit: rows[0][`limit_${field}`], remaining: rows[0][`remaining_${field}`], resetAt: rows[0][`reset_${field}`] }));
	} else {
		const [rows] = await admin.query(`SELECT capacity FROM ${schema}.db3_ai_provider_windows WHERE capacity IS NOT NULL`);
		assert.equal(rows.length, 1);
		capacity = JSON.parse(rows[0].capacity);
		const [[leases]] = await admin.query(`SELECT COUNT(*) AS active FROM ${schema}.db3_ai_provider_leases`);
		assert.equal(Number(leases.active), 0);
	}
	for (const [index, dimension] of dimensions.entries()) {
		const window = capacity[index];
		assert.equal(Number(window.limit), Number(fixture.headers[`x-ratelimit-limit-${dimension}`]));
		assert.ok(window.remaining != null, `The ${dimension} remaining capacity was omitted.`);
		assert.equal(Number(window.remaining), 0);
		const elapsed = Number(window.resetAt) - observed;
		assert.ok(Math.abs(elapsed - fixture.resetAfterDimensionMs[index]) < 1_500,
			`${edition.name} stored ${elapsed} ms for the ${dimension} reset.`);
	}
}

/** Waits for one already persisted due time before invoking a replacement worker. */
function waitForJob(available) {
	return delay(Math.max(0, available - Date.now()) + 80);
}

/** Verifies the same deferred delivery across web, one-shot workers and web replacement. */
async function exercise(edition, provider, ca) {
	const schema = 'notescapacity_' + randomBytes(6).toString('hex');
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	const endpoint = `${provider}/${edition.name}/v1`;
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port || 3306})/${schema}?parseTime=true`;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.toString(),
		DB3_DEMO_DATABASE_URL: db.toString(), DB3_DATABASE_DSN: dsn, DB3_DEMO_DATA_ROOT: directory,
		DB3_DEMO_PORT: String(port), DB3_NOTES_FILES: resolve(directory, 'files'), DB3_DEMO_AI_MODE: 'live',
		DB3_AI_BASE_URL: endpoint, DB3_AI_CA_FILE: ca, DB3_AI_MODEL: fixture.model, DB3_AI_API_KEY: 'notes-capacity-fixture',
		OPENAI_BASE_URL: endpoint, OPENAI_MODEL: fixture.model, OPENAI_API_KEY: 'notes-capacity-fixture', OPENAI_AGENTS_TRACING_DISABLED: 'true',
		DB3_AI_RATE_LIMIT_SCOPE: 'notes-provider-capacity-test', AI_RATE_LIMITER_DISABLED: 'false',
		DB3_NOTES_ASSISTANT_PROVIDERS: '[{"provider":"openai"}]',
		OPENROUTER_API_KEY: '', GROQ_API_KEY: '', XAI_API_KEY: '', DEEPSEEK_API_KEY: '',
		DB3_NOTES_IMAGE_MODEL: fixture.image.model,
		DB3_NOTES_COMPACT_AFTER_TOKENS: '12000', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', GOOGLE_AUTH_CLIENT_ID: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const state = { calls: [], imageCalls: 0, started: Promise.withResolvers(), release: Promise.withResolvers() };
	states.set(edition.name, state);
	await admin.query('CREATE DATABASE ' + schema);
	const host = { ...edition, env };
	let stop;
	let first;
	/** Processes one due delivery through the edition's usual standalone worker command. */
	function worker() {
		return runFile(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
	}
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start(host);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST',
			body: { name: 'Capacity fixture', email: 'capacity@example.test', password: 'fixture-password-123' } });
		assert.ok(cookie);
		const note = (await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note })).data.note.id;
		const path = `/api/notes/${note}/conversation`;
		first = request(origin, path, 200, { method: 'POST', cookie, body: { message: fixture.first.message } });
		first.catch(() => {});
		await bounded(state.started.promise, 8_000, 'Initial provider request');
		const queued = (await request(origin, `${path}/queue`, 202, { method: 'POST', cookie,
			idempotencyKey: 'capacity-queued-turn', body: { message: fixture.second.message } })).data;
		const pending = await queuedJob(edition, schema, queued.jobId);
		await worker();
		const unknown = await queuedJob(edition, schema, queued.jobId);
		assert.equal(unknown.attempts, 0, 'Waiting for the initial observation must preserve the retry budget.');
		assert.ok(unknown.available > pending.available, 'The unknown bucket should schedule another eligible time.');
		assert.equal(state.calls.length, 1, 'The second process must defer before HTTP dispatch.');

		state.release.resolve();
		assert.equal((await first).data.text, fixture.first.reply);
		await verifyObservation(edition, schema, state.observed);
		const observed = await snapshots(edition.name, schema, false);
		assert.equal(observed.length, 1);
		assert.equal(observed[0].status, 'completed');
		verifySnapshot(observed[0].snapshot, fixture.headers, fixture.resetAfterDimensionMs, state.observed);
		await waitForJob(unknown.available);
		await worker();
		const exhausted = await queuedJob(edition, schema, queued.jobId);
		assert.equal(exhausted.attempts, 0, 'Learned provider exhaustion must preserve the retry budget.');
		assert.ok(exhausted.available >= state.observed + latestReset - 1_000,
			`Expected the later project-token reset to control the job, got ${exhausted.available - state.observed} ms.`);
		assert.equal(state.calls.length, 1, 'Reported exhaustion must prevent a second dispatch before reset.');
		assert.equal((await stop()).code, 0);
		stop = undefined;

		await waitForJob(exhausted.available);
		await worker();
		stop = await start(host);
		const receipt = `${path}/${queued.conversationId}/runs/${queued.requestId}`;
		const { data } = await request(origin, receipt, 200, { cookie });
		assert.equal(data.status, 'completed');
		assert.equal(data.text, fixture.second.reply);
		assert.equal(state.calls.length, 2);
		assert.ok(state.calls[1] >= state.observed + latestReset - 1_000);
		assert.ifError(state.error);
		const usage = (await request(origin, receipt + '/usage', 200, { cookie })).data;
		assert.equal(usage.providerRequestCount, 1, 'Deferred attempts must not count as paid provider work.');
		assert.equal(usage.inputTokens, fixture.usage.input_tokens);
		assert.deepEqual(await snapshots(edition.name, schema, false), observed);
		await verifyImageDefaults(edition.name, schema, origin, cookie, note, state);
		assert.ifError(state.error);
		console.log(`${edition.name} Notes verified shared provider deferral, local image fallback, and request audit snapshots`);
	} finally {
		state.release.resolve();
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
	const editions = notesAiRoles(go, rust, root);
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
		password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	const queueTables = {
		TypeScript: { jobs: 'jobs', available: 'available_at*1000' },
		Go: { jobs: 'db3_go_jobs', available: 'UNIX_TIMESTAMP(available_at)*1000' },
		Rust: { jobs: 'db3_queue_jobs', available: 'available_at_ms' },
	};
	for (const edition of editions) {
		await verifyCompatibilityCase('ai.provider-capacity.v1', edition.name,
			() => exercise({ ...edition, ...queueTables[edition.name] }, edition.name === 'Go' ? secure : plain, cert));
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
