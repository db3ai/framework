import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { loopbackCertificates } from './loopback-tls.mjs';
import { availablePort, bounded, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && extra.length === 0, 'Supply the Go and Rust Notes checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use a disposable MariaDB on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-provider-credentials-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(join(tmpdir(), 'db3-notes-provider-credentials-'));
let state;
let sql;
let provider;

/** Accepts exactly the owner-configured key, model and note through the real Responses request. */
async function modelRequest(incoming, outgoing) {
	try {
		assert.ok(state?.expected, 'A request reached the provider before the app trusted it.');
		state.calls++;
		const expected = state.expected;
		assert.equal(incoming.method, 'POST');
		assert.equal(incoming.url, `/${state.edition}/v1/responses`);
		assert.equal(incoming.headers.authorization, `Bearer ${expected.key}`);
		const chunks = [];
		let bytes = 0;
		for await (const chunk of incoming) {
			bytes += chunk.length;
			assert.ok(bytes < 32 * 1024);
			chunks.push(chunk);
		}
		const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.equal(input.model, expected.model);
		assert.equal(input.store, false);
		assert.equal(input.max_output_tokens, 400);
		assert.ok(JSON.stringify(input.input).includes(JSON.stringify(fixture.note.title + '\n\n' + fixture.note.body)));
		const output = [{ type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text: expected.text, annotations: [] }] }];
		outgoing.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			id: 'resp_credentials_' + state.calls, object: 'response', created_at: 1, status: 'completed', model: expected.model,
			output, usage: { input_tokens: 22, output_tokens: 9, total_tokens: 31 },
		}));
	} catch (error) {
		if (state) state.failure ??= error;
		outgoing.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Provider fixture refused the call.' } }));
	}
}

/** Builds the common Notes environment without using the invoking process's provider configuration. */
function environment(db, directory, port, endpoint) {
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port})/${db.pathname.slice(1)}?parseTime=true`;
	return {
		...process.env, NODE_ENV: 'test', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
		APP_ORIGIN: `http://127.0.0.1:${port}`, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.href,
		DB3_DEMO_DATABASE_URL: db.href, DB3_DATABASE_DSN: dsn, DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_FILES: join(directory, 'files'), DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		OPENAI_API_KEY: '', OPENAI_MODEL: '', OPENAI_BASE_URL: endpoint,
		DB3_AI_API_KEY: '', DB3_AI_MODEL: '', DB3_AI_BASE_URL: '', DB3_AI_CA_FILE: '', DB3_AI_RATE_LIMIT_SCOPE: '',
		OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		AI_PROVIDER_CHAIN: '', AI_PROVIDER_DISABLED: '', AI_PROVIDER_OUTAGE: '', OPENAI_AGENTS_TRACING_DISABLED: 'true',
		NODE_TLS_REJECT_UNAUTHORIZED: '1', NODE_EXTRA_CA_CERTS: '', DB3_DEMO_AI_MODE: 'simulated',
		DB3_NOTES_AI_CREDITS: '', DB3_NOTES_AI_OUTPUT_BUDGET: '', DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '',
		DB3_NOTES_SUMMARY_PROVIDERS: '', DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_FILE_SEARCH_STORE: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', STRIPE_SECRET_KEY: '', DB3_NOTES_STRIPE_WEBHOOK_SECRET: '',
	};
}

/** Creates a test-only user through the public Notes registration route. */
async function register(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name, email: `${name}@example.test`, password: 'local-provider-credential-fixture',
	} });
	assert.ok(cookie);
	return cookie;
}

/** Restarts the Notes role with optional credentials while preserving its application database. */
async function runNotes(edition, env, use) {
	const stop = await start({ ...edition, env });
	try { return await use(); }
	finally { assert.equal((await stop()).code, 0, `${edition.name} Notes shutdown`); }
}

/** Supplies one synthetic account and the optional app-owned CA to the actual web process. */
function account(env, step, ca = '') {
	return { ...env, OPENAI_API_KEY: step.key, OPENAI_MODEL: step.setting, DB3_DEMO_AI_MODE: 'live',
		DB3_AI_CA_FILE: ca, NODE_EXTRA_CA_CERTS: ca };
}

/** Exercises startup, certificate rejection, the first trusted request and credential rotation. */
async function exercise(edition, providerPort, ca) {
	const schema = 'notes_credentials_' + randomBytes(6).toString('hex');
	const db = new URL(database);
	db.pathname = '/' + schema;
	const directory = join(root, edition.name);
	await mkdir(directory);
	const endpoint = `https://127.0.0.1:${providerPort}/${edition.name}/v1`;
	const env = environment(db, directory, await availablePort(), endpoint);
	const origin = env.APP_ORIGIN;
	state = { edition: edition.name, expected: null, calls: 0 };
	await sql.query('CREATE DATABASE ' + schema);
	try {
		prepare(`${edition.name} Notes migrate`, edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		const { path, owner, other } = await runNotes(edition, env, async () => {
			const owner = await register(origin, 'credential-owner');
			const other = await register(origin, 'other-reader');
			const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
			return { path: '/api/notes/' + note.id, owner, other };
		});
		/** Reads only the public response and checks that neither configured key is present. */
		async function checked(pathname, status, options) {
			const { data } = await request(origin, pathname, status, options);
			for (const { key } of [fixture.initial, fixture.rotated]) {
				assert.ok(!JSON.stringify(data).includes(key), 'A provider credential appeared in a Notes reply.');
			}
			return data;
		}
		state.handshake = Promise.withResolvers();
		await runNotes(edition, account(env, fixture.initial), async () => {
			await checked(path + '/summarise', 502, { method: 'POST', cookie: owner });
			await bounded(state.handshake.promise, 5_000, `${edition.name} TLS rejection`);
			assert.equal(state.calls, 0);
			assert.ifError(state.failure);
		});
		state.handshake = undefined;
		state.expected = fixture.initial;
		const history = await runNotes(edition, account(env, fixture.initial, ca), async () => {
			await checked(path + '/summarise', 404, { method: 'POST', cookie: other });
			await checked(path + '/summarise', 400, { method: 'POST', cookie: owner, body: { apiKey: 'untrusted-client-value' } });
			assert.equal(state.calls, 0);
			const summary = await checked(path + '/summarise', 200, { method: 'POST', cookie: owner });
			assert.equal(summary.text, fixture.initial.text);
			assert.ok(summary.conversationId);
			assert.equal(state.calls, 1);
			return path + '/summaries/' + summary.conversationId;
		});
		state.expected = fixture.rotated;
		await runNotes(edition, account(env, fixture.rotated, ca), async () => {
			await checked(history, 404, { cookie: other });
			const saved = await checked(history, 200, { cookie: owner });
			assert.ok(saved.messages.some(message => message.role === 'assistant' && message.text === fixture.initial.text));
			const summary = await checked(path + '/summarise', 200, { method: 'POST', cookie: owner });
			assert.equal(summary.text, fixture.rotated.text);
			assert.equal(state.calls, 2);
			assert.ifError(state.failure);
		});
	} finally {
		state = undefined;
		await sql.query('DROP DATABASE ' + schema);
	}
}

try {
	const { key, leaf, ca } = loopbackCertificates(root, '127.0.0.1', 'Local db3 Notes provider fixture CA');
	provider = createServer({ key: await readFile(key), cert: await readFile(leaf) }, modelRequest);
	provider.on('tlsClientError', () => state?.handshake?.resolve());
	provider.listen(0, '127.0.0.1');
	await once(provider, 'listening');
	sql = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	const binaries = notesFixtureBinaries(resolve(go), resolve(rust), root);
	for (const edition of notesWebRoles(resolve(go), resolve(rust), binaries)) {
		await verifyCompatibilityCase('ai.provider-credentials.v1', edition.name, () => exercise(edition, provider.address().port, ca));
	}
} finally {
	try { await sql?.end(); }
	finally {
		try {
			if (provider?.listening) await new Promise(done => { provider.close(done); provider.closeAllConnections(); });
		} finally { await rm(root, { recursive: true, force: true }); }
	}
}
