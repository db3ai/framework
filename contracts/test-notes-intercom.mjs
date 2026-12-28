import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'mysql2/promise';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && !extra.length, 'Use test-notes-intercom.mjs GO_CHECKOUT RUST_CHECKOUT.');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1');
const account = { host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5000 };
const fixture = JSON.parse(await readFile(new URL('./fixtures/intercom-delivery-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(join(tmpdir(), 'db3-intercom-'));
const providerHost = 'api.intercom.io';
const acceptance = { id: fixture.messageId };
const contact = { id: fixture.contactId, role: 'user' };
const mode = 'notes:intercom';
let administrator;
let provider;
let expected = [];

/** Verifies each real request before sending the queued external provider response. */
async function receive(path, headers, body) {
	const step = expected.shift();
	assert.ok(step, 'Unexpected request to the simulated provider.');
	assert.equal(path, step.path);
	assert.equal(headers.host, providerHost);
	assert.equal(headers.authorization, `Bearer ${fixture.accessToken}`);
	assert.equal(headers['intercom-version'], '2.14');
	assert.match(headers['content-type'], /^application\/json(?:;|$)/i);
	const sent = JSON.parse(body);
	if (step.path === '/events') {
		assert.ok(Number.isSafeInteger(sent.created_at) && Math.abs(Date.now() / 1000 - sent.created_at) < 10);
		delete sent.created_at;
	}
	assert.deepEqual(sent, step.body);
	if (step.delay) await delay(step.delay);
	return step.response;
}

/** Runs the edition's public operator command with a JSON document on stdin. */
async function submit(edition, env, input) {
	return new Promise(accept => {
		const child = execFile(edition.command, [...edition.prefix, mode], {
			cwd: edition.cwd, env, timeout: 25_000, maxBuffer: 512 * 1024,
		}, (error, stdout, stderr) => accept({ status: error?.code ?? 0, stdout, stderr }));
		child.stdin.on('error', error => {
			if (error.code !== 'EPIPE') child.kill();
		});
		child.stdin.end(JSON.stringify(input));
	});
}

/** Describes one provider response with optional headers and serialized content. */
function reply(status, body, headers = {}) {
	return { status, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? '' : JSON.stringify(body) };
}

/** Checks the command receipt or safe refusal and ensures every provider call was expected. */
async function verify(edition, env, input, steps, result) {
	expected = [...steps];
	const completed = await submit(edition, env, input);
	assert.deepEqual(provider.failures, []);
	assert.deepEqual(expected.map(step => step.path), [], edition.name + ' pending provider requests');
	const diagnostic = completed.stdout + completed.stderr;
	assert.ok(!diagnostic.includes(fixture.accessToken) && !diagnostic.includes(fixture.privateProviderDetail),
		'CLI output exposed private provider data.');
	if (result instanceof RegExp) {
		assert.equal(completed.status, 1, edition.name + ' refusal: ' + diagnostic);
		assert.match(diagnostic, result);
	} else {
		assert.equal(completed.status, 0, edition.name + ' delivery: ' + diagnostic);
		assert.deepEqual(JSON.parse(completed.stdout.trim().split('\n').at(-1)), result);
	}
}

/** Uses the normal Notes migration and account creation routes before running provider cases. */
async function register(edition, env, origin, schema) {
	const migration = edition.migration;
	prepare(edition.name + ' migrate', migration.command ?? edition.command, migration.args, edition.cwd, env);
	const stop = await start({ ...edition, env });
	try {
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
			name: 'Fixture recipient', email: 'intercom-recipient@example.test', password: 'Synthetic Notes password 42!',
		} });
		assert.ok(cookie);
		const table = edition.name === 'Go' ? 'db3_go_users' : 'users';
		const [users] = await administrator.query('SELECT id FROM ??.?? WHERE email=?', [schema, table, 'intercom-recipient@example.test']);
		assert.equal(users.length, 1);
		return users[0].id;
	} finally {
		assert.equal((await stop()).code, 0);
	}
}

/** Creates an isolated Notes tenant and checks the consumer's complete provider sequence. */
async function exercise(edition) {
	const directory = join(root, edition.name);
	await mkdir(directory);
	const schema = 'db3_intercom_' + randomBytes(6).toString('hex');
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	const uri = new URL(database);
	uri.pathname = '/' + schema;
	const env = {
		...process.env, ...provider.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: port, DB3_DEMO_PORT: port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: uri.href, DB3_DEMO_DATABASE_URL: uri.href,
		DB3_DATABASE_DSN: `${account.user}:${account.password}@tcp(${account.host}:${account.port})/${schema}?parseTime=true`,
		APP_KEY: 'base64:' + Buffer.alloc(32, 7).toString('base64'), DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_FILES: join(directory, 'files'), DB3_STORAGE_DISKS: '{}', DB3_NOTES_DISK: '',
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', DB3_NOTES_QUEUE_URL: '', QUEUE_REDIS_URL: '',
		APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WEB_PUSH: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		INTERCOM_ACCESS_TOKEN: fixture.accessToken, INTERCOM_ADMIN_ID: fixture.adminId,
		INTERCOM_EXTRA_CA_FILE: provider.ca, INTERCOM_TIMEOUT_MS: '10000',
	};
	await administrator.query('CREATE DATABASE ?? DEFAULT CHARACTER SET utf8mb4', [schema]);
	try {
		const userId = await register(edition, env, origin, schema);
		const event = { userId, mode: 'event', eventName: fixture.eventName, metadata: fixture.metadata };
		const action = { label: fixture.message.actionLabel, href: origin + '/draft/../notes?a=1&b=2' };
		const message = { userId, mode: 'message', message: { title: fixture.message.title, body: fixture.message.body, action } };
		const lookup = { path: '/contacts/search', body: { query: { field: 'external_id', operator: '=', value: userId } }, response: reply(200, { data: [contact] }) };
		const absent = { ...lookup, response: reply(200, { data: [] }) };
		const create = { path: '/contacts', body: { role: 'user', external_id: userId }, response: reply(201, contact) };
		const submitEvent = { path: '/events', body: { event_name: fixture.eventName, user_id: userId, metadata: fixture.metadata }, response: reply(202) };
		const submitMessage = { path: '/messages', body: {
			message_type: 'inapp', from: { type: 'admin', id: fixture.adminId }, to: { type: 'user', id: fixture.contactId },
			body: '<p><strong>&lt;Ready&gt; &quot;yes&quot;</strong></p><p>A &amp; B<br>Owner&#39;s note</p>' +
				`<p><a href="${origin}/notes?a=1&amp;b=2">Open &lt;Notes&gt;</a></p>`,
			create_conversation_without_contact_reply: false,
		}, response: reply(200, acceptance) };
		const acceptedEvent = { status: 'accepted', mode: 'event' };
		const acceptedMessage = { status: 'accepted', mode: 'message', id: fixture.messageId };

		await verify(edition, { ...env, INTERCOM_ADMIN_ID: '' }, event, [lookup, submitEvent], acceptedEvent);
		await verify(edition, env, { userId, mode: 'event', eventName: fixture.eventName },
			[lookup, { ...submitEvent, body: { ...submitEvent.body, metadata: {} } }], acceptedEvent);
		await verify(edition, env, message, [absent, create, submitMessage], acceptedMessage);
		await verify(edition, env, event, [absent, { ...create, response: reply(409) }, lookup, submitEvent], acceptedEvent);
		await verify(edition, env, event, [{ ...lookup, response: reply(200, { data: [contact, contact] }) }], /Intercom could not accept/);
		await verify(edition, env, event, [{ ...lookup, response: reply(200, ['malformed contact lookup']) }], /Intercom could not accept/);
		await verify(edition, env, event, [{ ...lookup, response: reply(200, { data: [{ ...contact, role: 'lead' }] }) }], /Intercom could not accept/);
		await verify(edition, env, event, [lookup, { ...submitEvent, response: reply(429, fixture.privateProviderDetail) }], /Intercom event submission failed \(429\)/);
		await verify(edition, env, event, [{ ...lookup, response: reply(302, undefined, { Location: `https://${providerHost}/unexpected` }) }], /Intercom could not accept/);
		await verify(edition, env, message, [lookup, { ...submitMessage, response: reply(200, {}) }], /Intercom could not accept/);

		await verify(edition, env, { ...event, userId: '01J00000000000000000000001' }, [], /selected Notes user does not exist/i);
		await verify(edition, { ...env, INTERCOM_ACCESS_TOKEN: '' }, event, [], /Intercom delivery is not configured/);
		await verify(edition, { ...env, INTERCOM_ADMIN_ID: '' }, message, [], /Intercom delivery is not configured/);
		for (const href of ['https://outside.example.test/notes', origin.replace('://', '://person@') + '/notes']) {
			await verify(edition, env, { ...message, message: { ...message.message, action: { ...action, href } } }, [], /absolute link to this Notes application/);
		}
		await verify(edition, env, { ...event, eventName: 'Caps' }, [], /Intercom could not accept/);
		await verify(edition, env, { ...event, metadata: { text: '😀'.repeat(128) } }, [], /Intercom could not accept/);
		await verify(edition, { ...env, INTERCOM_TIMEOUT_MS: '1800' }, event, [
			{ ...lookup, delay: 1000 }, { ...submitEvent, delay: 1000 },
		], /Intercom could not accept/);
	} finally {
		await administrator.query('DROP DATABASE ??', [schema]);
	}
}

try {
	provider = await startLoopbackProvider(providerHost, 'Intercom', receive, 96 * 1024);
	const editions = notesWebRoles(resolve(go), resolve(rust), notesFixtureBinaries(resolve(go), resolve(rust), root));
	administrator = await createConnection(account);
	for (const edition of editions) {
		await verifyCompatibilityCase('realtime.intercom-notifications.v1', edition.name, () => exercise(edition));
	}
} finally {
	try { await administrator?.end(); }
	finally {
		try { await provider?.close(); }
		finally { await rm(root, { recursive: true, force: true }); }
	}
}
