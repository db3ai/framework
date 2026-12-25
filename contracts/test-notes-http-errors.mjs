import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request as proxyRequest } from 'node:http';
import { createServer as https, get as getWireResponse } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { createConnection } from 'mysql2/promise';
import { availablePort, databaseLink, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goRoot, rustRoot] = process.argv.slice(2);
assert.ok(goRoot && rustRoot, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('./fixtures/http-errors-v1.json', import.meta.url), 'utf8'));
const bodyLimits = JSON.parse(await readFile(new URL('./fixtures/notes-http-body-limits-v1.json', import.meta.url), 'utf8'));
const { unavailable } = JSON.parse(await readFile(new URL('./fixtures/queue-connection-recovery-v1.json', import.meta.url), 'utf8'));
const referencePattern = new RegExp(fixture.referencePattern);
const storageFailurePattern = new RegExp(fixture.storageFailureDetail, 'i');
const databaseFailurePattern = new RegExp(fixture.databaseFailureDetail, 'i');
const go = resolve(goRoot);
const rust = resolve(rustRoot);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-http-errors-'));
const credentials = { email: 'error-fixture@example.test', name: 'Support fixture', password: 'disposable-fixture-password' };
let admin;

/** Gives the development process an owned HTTPS origin for testing its production configuration. */
async function httpsOrigin(port, tls) {
	const edge = https(tls, (incoming, reply) => {
		const backend = proxyRequest({ hostname: '127.0.0.1', port, path: incoming.url, method: incoming.method,
			headers: { ...incoming.headers, 'x-forwarded-proto': 'https' },
		}, response => {
			reply.writeHead(response.statusCode, response.headers);
			response.on('error', () => reply.destroy());
			response.pipe(reply);
		});
		backend.on('error', () => reply.headersSent ? reply.destroy() : reply.writeHead(503).end());
		reply.once('close', () => backend.destroy());
		incoming.pipe(backend);
	});
	edge.listen(0, '127.0.0.1');
	await once(edge, 'listening');
	return {
		origin: 'https://127.0.0.1:' + edge.address().port,
		/** Closes the fixture listener and any owned keep-alive connections. */
		close() {
			return new Promise((done, reject) => {
				edge.close(error => error ? reject(error) : done());
				edge.closeAllConnections();
			});
		},
	};
}

/** Parses only complete structured log records from the owned processes. */
function supportLog(source) {
	return source.split(/\r?\n/).flatMap(line => {
		try {
			const record = JSON.parse(line);
			if ((record.msg ?? record.message) !== 'Request failed with server error') return [];
			return [record.fields ?? record];
		} catch {
			return [];
		}
	});
}

/** Checks the same protected envelope and removes private diagnostic data from the wire. */
function assertPrivateFailure(result) {
	const { reference, ...body } = result.data;
	assert.match(reference, referencePattern);
	assert.deepEqual(body, fixture.failureEnvelope);
	assert.equal(result.headers.get('cache-control'), 'no-store');
	assert.match(result.headers.get('content-type'), /^application\/json/);
	return reference;
}

/** Correlates one wire reference with exactly one original failure in the trusted log. */
function assertCaptured(log, reference, status, path, detail) {
	const matches = log.filter(record => record.reference === reference);
	assert.equal(matches.length, 1, 'One support record should be retained for ' + reference);
	const [record] = matches;
	assert.equal(record.statusCode, status);
	assert.ok((record.requestPath ?? record.requestUrl)?.endsWith(path));
	const evidence = JSON.stringify(record);
	if (detail instanceof RegExp) assert.match(evidence, detail, 'The original failure detail should be server-side');
	else assert.ok(evidence.includes(detail), 'The original failure detail should be server-side');
}

/** Reads a buffered response with exact fetch metadata instead of Fetch's automatic mode header. */
async function readJSONVariant(origin, path, cookie, mode) {
	const headers = { Cookie: cookie, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'Sec-Fetch-Mode': mode };
	const response = await new Promise((resolve, reject) => {
		const connection = getWireResponse(origin + path, { headers, signal: AbortSignal.timeout(12_000) }, resolve);
		connection.once('error', reject);
	});
	let body = '';
	response.setEncoding('utf8');
	for await (const chunk of response) body += chunk;
	return { status: response.statusCode, headers: new Headers(response.headers), body, data: JSON.parse(body) };
}

/** Checks wire spacing, content type and cache negotiation separately from the decoded data. */
function assertJSONRepresentation(result, expectedStatus, indent) {
	assert.equal(result.status, expectedStatus);
	assert.match(result.headers.get('content-type'), /^application\/json/);
	assert.match(result.headers.get('vary') ?? '', /(?:^|,\s*)sec-fetch-mode(?:,|$)/i);
	assert.equal(result.body.trim(), JSON.stringify(result.data, null, indent));
	const length = result.headers.get('content-length');
	if (length) assert.equal(Number(length), Buffer.byteLength(result.body));
}

/** Checks the final response, withholds bytes for declared-length probes and closes the owned connection. */
async function assertInputFailure(port, path, headers, body, status, expected) {
	const upload = proxyRequest({ hostname: '127.0.0.1', port, path, method: 'POST', agent: false,
		signal: AbortSignal.timeout(12_000), headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
	});
	try {
		const response = once(upload, 'response');
		if (body === undefined) upload.flushHeaders();
		else if (Array.isArray(body)) {
			for (const chunk of body) upload.write(chunk);
			upload.end();
		} else upload.end(body);
		const [reply] = await response;
		const chunks = [];
		for await (const chunk of reply) chunks.push(chunk);
		assert.equal(reply.statusCode, status, path);
		assert.match(reply.headers['content-type'] ?? '', /^application\/json/);
		assert.equal(reply.headers['cache-control'], 'no-store');
		assert.deepEqual(JSON.parse(Buffer.concat(chunks)), expected);
	} finally {
		upload.destroy();
	}
}

/** Exercises authenticated and unauthenticated request admission before Notes route execution. */
async function exerciseInputFailures(port, origin, cookie) {
	const { inputFailures } = fixture;
	const path = '/api/notes/import';
	const declared = { Cookie: cookie, 'Content-Length': String(bodyLimits.importBytes + 1), Expect: '100-continue' };
	await assertInputFailure(port, path, declared, undefined, 403, inputFailures.origin);
	await assertInputFailure(port, path, { ...declared, Origin: 'https://unrelated.example.test' }, undefined, 403, inputFailures.origin);
	await assertInputFailure(port, path, { ...declared, Origin: [origin, origin] }, undefined, 403, inputFailures.origin);
	await assertInputFailure(port, '/api/note-workspaces/fixture/files', {
		...declared, 'Content-Length': String(bodyLimits.workspaceFileBytes + 1),
	}, undefined, 403, inputFailures.origin);
	await assertInputFailure(port, '/api/notes/billing/webhook', declared, undefined, 403, inputFailures.origin);
	await assertInputFailure(port, path, { ...declared, Origin: origin }, undefined, 413, inputFailures.tooLarge);
	await assertInputFailure(port, path, { Cookie: cookie, Origin: origin, 'Transfer-Encoding': 'chunked' },
		Buffer.alloc(bodyLimits.importBytes + 1, 32), 413, inputFailures.tooLarge);
	await assertInputFailure(port, path, { Origin: origin, 'Content-Length': '1' }, '{', 400, inputFailures.invalidJson);
	await assertInputFailure(port, path, { Origin: origin, 'Content-Length': '0' }, '', 400, inputFailures.emptyJson);
}

/** Blocks the fixture's media directory for one authorized write on the local disk. */
async function rejectWorkspaceStorageWrite(origin, revisions, cookie, disk, body) {
	const media = resolve(disk, 'media');
	const backup = `${media}-available`;
	await rename(media, backup);
	try {
		await writeFile(media, 'The disposable media directory is unavailable.', { flag: 'wx', mode: 0o600 });
		try {
			const rejected = await request(origin, revisions, 500, { method: 'POST', cookie, body });
			return { reference: assertPrivateFailure(rejected), path: revisions };
		} finally {
			await rm(media);
		}
	} finally {
		await rename(backup, media);
	}
}

/** Checks workspace input rejection and keeps the saved revision readable through a disk failure. */
async function exerciseWorkspaceInputFailures(port, origin, cookie, disk) {
	const { inputFailures } = fixture;
	const { data: { workspace } } = await request(origin, '/api/note-workspaces', 201, {
		method: 'POST', cookie, body: { name: 'Workspace input fixture' },
	});
	const collection = `/api/note-workspaces/${workspace.id}/files`;
	const content = 'This file survives rejected requests.';
	const { data: { file } } = await request(origin, collection, 201, {
		method: 'POST', cookie, body: { path: 'contract.txt', content },
	});
	const member = `${collection}/${file.id}`;
	const revisions = `${member}/versions`;
	await assertInputFailure(port, collection, { Origin: origin, 'Transfer-Encoding': 'chunked' },
		['{"path":', '"other.txt"'], 400, inputFailures.invalidJson);
	await assertInputFailure(port, revisions, { Origin: origin, Cookie: cookie, 'Content-Length': '0' }, '', 400, inputFailures.emptyJson);
	await assertInputFailure(port, revisions, { Origin: origin, 'Content-Length': String(bodyLimits.workspaceFileBytes + 1), Expect: '100-continue' },
		undefined, 413, inputFailures.tooLarge);
	await assertInputFailure(port, collection, { Origin: origin, Cookie: cookie, 'Transfer-Encoding': 'chunked' },
		[Buffer.alloc(bodyLimits.workspaceFileBytes, 32), ' '], 413, inputFailures.tooLarge);
	const retryBody = { content: 'This revision needs available storage.' };
	const failure = disk ? await rejectWorkspaceStorageWrite(origin, revisions, cookie, disk, retryBody) : undefined;
	const { data: { files } } = await request(origin, collection, 200, { cookie });
	assert.deepEqual(files, [file]);
	const current = await fetch(origin + member, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000) });
	assert.equal(current.status, 200);
	assert.equal(await current.text(), content);
	if (failure) {
		const { data: { file: saved } } = await request(origin, revisions, 201, { method: 'POST', cookie, body: retryBody });
		assert.notEqual(saved.version, file.version);
		const retried = await fetch(origin + member, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000) });
		assert.equal(retried.status, 200);
		assert.equal(await retried.text(), retryBody.content);
	}
	return failure;
}

/** Proves readiness, session handling and saved-note recovery through a real connection loss. */
async function exerciseDatabaseOutage(origin, link, { cookie, path }, profile) {
	const before = await request(origin, path, 200, { cookie });
	assert.equal((await request(origin, '/health', 200)).data.checks.database.status, 'ok');
	let healthReference, readReference;
	link.interrupt({ reset: true });
	try {
		const health = await request(origin, '/health', unavailable.statusCode);
		assert.equal(health.headers.get('cache-control'), 'no-store');
		if (profile.diagnostics) {
			assert.equal(health.data.status, unavailable.status);
			const { durationMs } = health.data.checks.database;
			assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
			assert.deepEqual(health.data.checks.database, { status: unavailable.status, message: unavailable.message, durationMs });
		} else healthReference = assertPrivateFailure(health);
		await request(origin, path, 401);
		const failedRead = await request(origin, path, 500, { cookie });
		assert.equal(failedRead.headers.get('set-cookie'), null);
		if (profile.diagnostics) {
			readReference = failedRead.data.reference;
			assert.match(readReference, referencePattern);
			assert.match(failedRead.data.message, databaseFailurePattern);
		} else readReference = assertPrivateFailure(failedRead);
	} finally {
		link.restore();
	}
	assert.equal((await request(origin, '/health', 200)).data.checks.database.status, 'ok');
	assert.deepEqual((await request(origin, path, 200, { cookie })).data, before.data);
	return { healthReference, readReference };
}

/** Exercises the same Notes process and its private support records in one configuration. */
async function exerciseProfile(edition, origin, env, schema, profile, identity, link) {
	let output = '';
	const stop = await start({ ...edition, env: { ...env, NODE_ENV: profile.environment },
		onOutput(chunk) { output = (output + chunk).slice(-131072); },
	});
	const table = `${schema}.${edition.table}`;
	let captured, unconfiguredPath, modelFailure, storageFailure, outage, fixtureFailure;
	try {
		if (!identity.cookie) {
			identity.cookie = (await request(origin, '/api/register', 201, { method: 'POST', body: credentials })).cookie;
			assert.ok(identity.cookie);
			const created = (await request(origin, '/api/notes', 201, {
				method: 'POST', cookie: identity.cookie, body: fixture.note,
			})).data.note;
			identity.path = '/api/notes/' + created.id;
		}
		const { cookie, path } = identity;
		await exerciseInputFailures(Number(env.PORT), origin, cookie);
		storageFailure = await exerciseWorkspaceInputFailures(Number(env.PORT), origin, cookie,
			profile.diagnostics ? undefined : env.DB3_NOTES_FILES);
		await request(origin, path, 401);
		await request(origin, '/api/notes/' + fixture.notFoundId, 404, { cookie });
		assert.equal((await request(origin, path, 200, { cookie })).data.note.body, fixture.note.body);
		const navigation = await readJSONVariant(origin, path, cookie, 'navigate');
		const client = await readJSONVariant(origin, path, cookie, 'same-origin');
		assertJSONRepresentation(navigation, 200, 2);
		assertJSONRepresentation(client, 200, 0);
		assert.deepEqual(navigation.data, client.data);
		outage = await exerciseDatabaseOutage(origin, link, identity, profile);

		unconfiguredPath = path + '/embedding';
		modelFailure = await request(origin, unconfiguredPath, 503, { method: 'POST', cookie, body: {} });
		if (profile.diagnostics) assert.equal(modelFailure.data.message, fixture.unconfiguredDetail);
		else assertPrivateFailure(modelFailure);

		await admin.query(`ALTER TABLE ${table} RENAME COLUMN body TO support_fixture_body`);
		try {
			captured = await readJSONVariant(origin, path, cookie, 'navigate');
			assertJSONRepresentation(captured, 500, 2);
			if (profile.diagnostics) {
				assert.match(captured.data.reference, referencePattern);
				assert.ok(captured.data.message.includes(fixture.missingColumnDetail));
			} else assertPrivateFailure(captured);
		} finally {
			await admin.query(`ALTER TABLE ${table} RENAME COLUMN support_fixture_body TO body`);
		}
		assert.equal((await request(origin, path, 200, { cookie })).data.note.body, fixture.note.body);
	} catch (error) {
		fixtureFailure = error;
		throw error;
	} finally {
		try {
			assert.deepEqual(await stop(), { code: 0, signal: null }, output.slice(-8192));
			if (edition.runtimeTable) {
				const [[row]] = await admin.query(`SELECT COUNT(*) AS remaining FROM ${schema}.${edition.runtimeTable}`);
				assert.equal(row.remaining, 0, 'The process must remove its runtime marker after recovery.');
			}
		} catch (error) {
			if (fixtureFailure) throw new AggregateError([fixtureFailure, error], 'The request fixture and process shutdown failed.');
			throw error;
		}
	}
	const log = supportLog(output);
	assertCaptured(log, captured.data.reference, 500, identity.path, fixture.missingColumnDetail);
	if (outage.healthReference) assertCaptured(log, outage.healthReference, 503, '/health', unavailable.message);
	assertCaptured(log, outage.readReference, 500, identity.path, databaseFailurePattern);
	if (!profile.diagnostics) assertCaptured(log, modelFailure.data.reference, 503, unconfiguredPath, fixture.unconfiguredDetail);
	if (storageFailure) assertCaptured(log, storageFailure.reference, 500, storageFailure.path, storageFailurePattern);
	assert.ok(log.every(record => record.statusCode >= 500));
}

/** Resolves the same disposable database endpoint for all three Notes editions. */
function databaseEnvironment(url) {
	const user = decodeURIComponent(url.username);
	const password = decodeURIComponent(url.password);
	return {
		DATABASE_URL: url.href,
		DB3_DEMO_DATABASE_URL: url.href,
		DB3_DATABASE_DSN: `${user}:${password}@tcp(${url.hostname}:${url.port || 3306})${url.pathname}?parseTime=true`,
	};
}

/** Migrates a disposable schema and replaces the same packaged web process between profiles. */
async function exercise(edition, tls) {
	const schema = 'notes_http_errors_' + randomBytes(6).toString('hex');
	const dataRoot = resolve(root, edition.name);
	await mkdir(dataRoot);
	const port = String(await availablePort());
	const edge = await httpsOrigin(port, tls);
	const { origin } = edge;
	const url = new URL(database);
	url.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB_CONNECTION: 'mariadb',
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: dataRoot, DB3_NOTES_FILES: resolve(dataRoot, 'files'),
		DB3_NOTES_HTTP_ERROR_BOUNDARY: '1', DB3_NOTES_EMBEDDING_MODEL: '', DB3_NOTES_IMAGE_MODEL: '',
		DB3_DEMO_AI_MODE: 'demo', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', AI_PROVIDER_CHAIN: '',
		OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', APPS_MANAGE_ONLINE: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WORKSPACE_SUMMARY: '', DB3_NOTES_WEB_PUSH: '',
		DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '',
		PLATFORM_LOG_LEVEL: 'error', PLATFORM_LOG_FORMAT: 'json', PLATFORM_LOG_DEVTOOLS: '0', PLATFORM_LOG_FILE: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	delete env.DB3_NOTES_STRIPE_WEBHOOK_SECRET;
	let created = false, link;
	try {
		await admin.query('CREATE DATABASE ' + schema);
		created = true;
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd,
			{ ...env, ...databaseEnvironment(url) });
		link = await databaseLink(url.hostname, Number(url.port || 3306));
		url.port = String(link.port);
		const webEnv = { ...env, ...databaseEnvironment(url) };
		const identity = {};
		for (const profile of fixture.profiles) {
			try { await exerciseProfile(edition, origin, webEnv, schema, profile, identity, link); }
			catch (error) { throw new Error(`${edition.name} Notes ${profile.environment}: ${error.message}`, { cause: error }); }
		}
		console.log(edition.name + ' Notes matched origin and body admission, protected errors, dependency recovery and private support diagnostics');
	} finally {
		try { await Promise.all([edge.close(), link?.close()]); } finally {
			if (created) await admin.query('DROP DATABASE ' + schema);
		}
	}
}

try {
	const binaries = notesFixtureBinaries(go, rust, root);
	const rustBinary = resolve(root, 'db3-demo');
	const cert = resolve(root, 'notes.pem');
	const key = resolve(root, 'notes-key.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', key], { stdio: 'pipe', timeout: 15_000 });
	const tls = { key: await readFile(key), cert: await readFile(cert, 'utf8') };
	setDefaultCACertificates([...getCACertificates('default'), tls.cert]);
	await copyFile(binaries.rust, rustBinary, constants.COPYFILE_FICLONE);
	admin = await createConnection({
		host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000,
	});
	const tables = { TypeScript: 'notes', Go: 'db3_go_notes', Rust: 'demo_notes' };
	const runtimeTables = { Go: 'db3_go_app_runtimes', Rust: 'db3_app_runtimes' };
	for (const edition of notesWebRoles(go, rust, { ...binaries, rust: rustBinary })) {
		await verifyCompatibilityCase('requests.http-errors.v1', edition.name,
			() => exercise({ ...edition, table: tables[edition.name], runtimeTable: runtimeTables[edition.name] }, tls));
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
