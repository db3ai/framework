import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { availablePort, enrollAuthenticator, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && endpoint.hostname === '127.0.0.1', 'Use disposable loopback MariaDB.');
const fixture = JSON.parse(await readFile(new URL('fixtures/password-suspension-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { account, unknown, incorrect } = fixture;
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: starter, prefix: cli } = typescriptNotesProject();
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-password-suspension-'));
const execute = promisify(execFile);
const access = {
	host: endpoint.hostname, port: Number(endpoint.port || 3306),
	user: decodeURIComponent(endpoint.username), password: decodeURIComponent(endpoint.password),
	connectTimeout: 5_000,
};

/** Submits one fixed fixture password attempt to the owned Notes listener. */
async function signIn(origin, email, password) {
	const reply = await fetch(origin + '/api/login', {
		method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
		body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(12_000),
	});
	const data = await reply.json();
	const cookie = reply.headers.get('set-cookie')?.split(';')[0];
	if (reply.status === 429) assert.deepEqual(data, fixture.suspended);
	if (reply.status === 401) assert.deepEqual(data, fixture.invalid);
	if (reply.status !== 200) {
		assert.equal(cookie, undefined);
		assert.equal(reply.headers.get('cache-control'), 'no-store');
	}
	return { status: reply.status, cookie };
}

/** Checks the exact normalized key and reads the saved state without exposing credentials. */
async function attempt(connection, table, email) {
	const [[row]] = await connection.query(`
		SELECT id,identity,identity_hash,failed_attempts,suspension_id,suspended_at IS NOT NULL AS suspended
		FROM ?? WHERE identity=?`, [table, email]);
	assert.equal(row.identity, email);
	const hash = Buffer.isBuffer(row.identity_hash) ? row.identity_hash.toString('hex') : row.identity_hash;
	assert.equal(hash, createHash('sha256').update(email).digest('hex'));
	return { id: row.id, failures: row.failed_attempts, suspension: row.suspension_id, suspended: Boolean(row.suspended) };
}

/** Advances the test's saved suspension past the configured cooldown without waiting or polling. */
async function expireCooldown(connection, table, email) {
	const [result] = await connection.query(`
		UPDATE ?? SET suspended_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3))
		WHERE identity=? AND suspended_at IS NOT NULL`, [table, -fixture.elapsedBeforeExpiryTestSeconds, email]);
	assert.equal(result.affectedRows, 1);
}

/** Runs bounded, competing requests against the same fixture identity and verifies their outcomes. */
async function reachThreshold(origin, email, simultaneous = fixture.maxFailedAttempts) {
	const results = await Promise.all(Array.from({ length: simultaneous }, () => signIn(origin, email, incorrect)));
	const admitted = fixture.maxFailedAttempts - 1;
	assert.deepEqual(results.map(result => result.status).sort(), [
		...Array(admitted).fill(401), ...Array(simultaneous - admitted).fill(429),
	]);
}

/** Verifies password replacement, failed-transaction rollback and proof invalidation through real Notes routes. */
async function verifyPasswordChange(origin, connection, edition, env, outbox, unrelatedSession, renew = false) {
	const email = renew ? 'renew-owner@example.test' : 'change-owner@example.test';
	const path = '/api/account/password';
	const change = { currentPassword: account.password, password: account.replacement };
	const { cookie: first } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: 'Password change owner', email, password: account.password },
	});
	const { cookie: second } = await signIn(origin, email, account.password);
	assert.ok(first && second && first !== second);
	const { id } = (await request(origin, '/api/me', 200, { cookie: first })).data.user;
	const sessionsPath = '/api/account/sessions';
	const originalSessions = (await request(origin, sessionsPath, 200, { cookie: first })).data.sessions;
	assert.equal(originalSessions.length, 2);
	const settings = (await request(origin, '/api/auth/providers', 200, { cookie: first })).data;
	assert.equal(settings.passwordChangeRenewsSession ?? false, renew);
	await request(origin, path, 401, { method: 'POST', body: change });
	await request(origin, path, 403, { method: 'POST', body: change, cookie: first, requestOrigin: 'https://outside.example.test' });
	await request(origin, path, 400, { method: 'POST', body: { ...change, password: 'short' }, cookie: first });
	const refused = await request(origin, path, 401, {
		method: 'POST', body: { ...change, currentPassword: incorrect }, cookie: first,
	});
	assert.deepEqual(refused.data, { message: 'Current password is incorrect.' });
	assert.equal(refused.cookie, undefined);
	const previous = new Set(await readdir(outbox));
	await request(origin, '/api/password/forgot', 202, { method: 'POST', body: { email } });
	await execute(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
	const added = (await readdir(outbox)).filter(name => name.endsWith('.json') && !previous.has(name));
	assert.equal(added.length, 1);
	const { token, to } = JSON.parse(await readFile(resolve(outbox, added[0]), 'utf8'));
	assert.equal(to, email);
	assert.equal(typeof token, 'string');
	const code = await enrollAuthenticator(origin, first);
	const prior = await request(origin, '/api/login', 200, { method: 'POST', body: { email, password: account.password } });
	assert.equal(prior.cookie, undefined);
	assert.equal(typeof prior.data.twoFactor, 'string');

	// Inject the failure after password verification, at revocation or replacement issuance.
	const fault = renew ? `CREATE TRIGGER refuse_password_change BEFORE INSERT ON ?? FOR EACH ROW
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture issuance refusal'` :
		`CREATE TRIGGER refuse_password_change BEFORE UPDATE ON ?? FOR EACH ROW
		BEGIN IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
			SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture revocation refusal';
		END IF; END`;
	await connection.query(fault, [edition.sessions]);
	try {
		const interrupted = await request(origin, path, 500, { method: 'POST', cookie: first, body: change });
		assert.equal(interrupted.cookie, undefined);
	} finally {
		await connection.query('DROP TRIGGER refuse_password_change');
	}
	for (const cookie of [first, second]) {
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user.id, id);
	}
	const [[pending]] = await connection.query('SELECT COUNT(*) AS active FROM ?? WHERE user_id=? AND used_at IS NULL', [edition.resets, id]);
	assert.equal(Number(pending.active), 1);

	const deliveries = await Promise.all([first, second].map(cookie => fetch(origin + path, {
		method: 'POST', headers: {
			Origin: origin, Cookie: cookie, 'Content-Type': 'application/json',
			'User-Agent': 'Macintosh Chrome/142.0 Safari/537.36',
		},
		body: JSON.stringify(change), signal: AbortSignal.timeout(12_000),
	})));
	assert.deepEqual(deliveries.map(reply => reply.status).sort(), [200, 401]);
	const accepted = deliveries.find(reply => reply.ok);
	assert.deepEqual(await accepted.json(), renew ? { ok: true, sessionRenewed: true } : { ok: true });
	const header = accepted.headers.get('set-cookie');
	assert.ok(header);
	const replacement = header.split(';')[0];
	if (renew) {
		assert.match(header, /^[^=]+=[^;]+;.*HttpOnly/i);
		assert.ok(![first, second].includes(replacement));
		const { data: { sessions } } = await request(origin, sessionsPath, 200, { cookie: replacement });
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0].current, true);
		assert.equal(sessions[0].browser, 'Chrome');
		assert.equal(sessions[0].operatingSystem, 'macOS');
		assert.ok(!originalSessions.some(session => session.id === sessions[0].id));
		const lifetime = Date.parse(sessions[0].expiresAt) - Date.now();
		assert.ok(lifetime > 7 * 86_400_000 - 30_000 && lifetime < 7 * 86_400_000 + 5_000);
	} else {
		assert.match(header, /^[^=]+=;.*(?:Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
	}
	await deliveries.find(reply => !reply.ok).arrayBuffer();
	for (const cookie of [first, second]) {
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user, null);
	}
	assert.equal((await request(origin, '/api/me', 200, { cookie: unrelatedSession })).data.user.email, account.email);
	await request(origin, '/api/password/reset', 400, {
		method: 'POST', body: { token, email, password: account.password },
	});
	const oldChallenge = await request(origin, '/api/login/two-factor', 401, {
		method: 'POST', body: { challenge: prior.data.twoFactor, code },
	});
	assert.equal(oldChallenge.cookie, undefined);
	assert.equal((await signIn(origin, email, account.password)).status, 401);
	const renewed = await request(origin, '/api/login', 200, { method: 'POST', body: { email, password: account.replacement } });
	assert.equal(renewed.cookie, undefined);
	const { cookie } = await request(origin, '/api/login/two-factor', 200, {
		method: 'POST', body: { challenge: renewed.data.twoFactor, code },
	});
	assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user.id, id);
	console.log(edition.name + ' Notes passed password change, rollback and session and proof revocation.');
	if (renew) {
		console.log(edition.name + ' Notes passed atomic replacement session issuance.');
		return { cookie: replacement, userId: id };
	}
}

/** Verifies the real web and recovery roles through suspension, process replacement and cooldown. */
async function exercise(admin, edition) {
	const schema = 'notes_suspend_' + randomBytes(6).toString('hex');
	const directory = resolve(root, edition.name);
	const outbox = resolve(directory, 'outbox');
	const address = new URL(endpoint);
	address.protocol = 'mysql:';
	address.pathname = '/' + schema;
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: address.toString(),
		DB3_DEMO_DATABASE_URL: address.toString(), DB3_DATABASE_DSN: '', DB_HOST: access.host, DB_PORT: String(access.port),
		DB_USER: access.user, DB_PASSWORD: access.password, DB_DATABASE: schema,
		DB3_DEMO_PORT: String(port), DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_NOTES_IDENTITY_TABLE: edition.identityTable ?? '',
		DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE: '',
		DB3_NOTES_RECOVERY_OUTBOX: outbox, DB3_NOTES_RECOVERY_PROVIDER: '',
		AUTH_PASSWORD_SUSPENSION_MAX_ATTEMPTS: String(fixture.maxFailedAttempts),
		AUTH_PASSWORD_SUSPENSION_DURATION_MS: String(fixture.durationMs),
		APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_WEB_PUSH: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_CONNECTION: 'database', QUEUE_REDIS_URL: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '',
		AI_PROVIDER_CHAIN: '', DB3_DEMO_AI_MODE: 'simulated', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
		DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	let stop;
	let connection;
	await admin.query('CREATE DATABASE ??', [schema]);
	try {
		prepare(edition.name + ' Notes migration', edition.command, edition.migrate, edition.cwd, env);
		connection = await createConnection({ ...access, database: schema });
		const host = { ...edition, env };
		stop = await start(host);
		const { cookie: firstSession } = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: account.name, email: account.email, password: account.password },
		});
		assert.ok(firstSession);
		assert.equal((await signIn(origin, account.email.toUpperCase(), incorrect)).status, 401);
		assert.equal((await attempt(connection, edition.table, account.email)).failures, 1);
		assert.equal((await signIn(origin, account.email, account.password)).status, 200);
		assert.equal((await attempt(connection, edition.table, account.email)).failures, 0);

		await reachThreshold(origin, account.email, fixture.maxFailedAttempts + 1);
		await reachThreshold(origin, unknown);
		const ownerState = await attempt(connection, edition.table, account.email);
		const unknownState = await attempt(connection, edition.table, unknown);
		for (const state of [ownerState, unknownState]) {
			assert.equal(state.failures, fixture.maxFailedAttempts);
			assert.equal(state.suspended, true);
			assert.ok(state.suspension);
		}
		assert.equal((await request(origin, '/api/me', 200, { cookie: firstSession })).data.user.email, account.email);
		await connection.query('UPDATE ?? SET identity=NULL WHERE id=?', [edition.table, unknownState.id]);
		assert.equal((await stop()).code, 0);

		stop = await start(host);
		assert.equal((await signIn(origin, account.email, account.password)).status, 429);
		assert.equal((await signIn(origin, unknown, incorrect)).status, 429);
		assert.deepEqual(await attempt(connection, edition.table, account.email), ownerState);
		// A persisted digest-only row regains its address while keeping the occurrence.
		assert.deepEqual(await attempt(connection, edition.table, unknown), unknownState);
		await request(origin, '/api/password/forgot', 202, { method: 'POST', body: { email: account.email } });
		await execute(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
		const receipts = (await readdir(outbox)).filter(name => name.endsWith('.json'));
		assert.equal(receipts.length, 1);
		const { token, to } = JSON.parse(await readFile(resolve(outbox, receipts[0]), 'utf8'));
		assert.equal(to, account.email);
		assert.ok(token && typeof token === 'string');
		assert.deepEqual(await attempt(connection, edition.table, account.email), ownerState);
		await request(origin, '/api/password/reset', 400, {
			method: 'POST', body: { token, email: unknown, password: account.replacement },
		});
		assert.equal((await signIn(origin, account.email, account.password)).status, 429);
		assert.deepEqual(await attempt(connection, edition.table, account.email), ownerState);
		await request(origin, '/api/password/reset', 200, {
			method: 'POST', body: { token, email: account.email, password: account.replacement },
		});
		assert.deepEqual(await attempt(connection, edition.table, account.email),
			{ id: ownerState.id, failures: 0, suspension: null, suspended: false });
		assert.equal((await request(origin, '/api/me', 200, { cookie: firstSession })).data.user, null);
		assert.equal((await signIn(origin, account.email, account.password)).status, 401);
		assert.equal((await signIn(origin, account.email, account.replacement)).status, 200);
		await request(origin, '/api/password/reset', 400, {
			method: 'POST', body: { token, email: account.email, password: account.password },
		});

		await expireCooldown(connection, edition.table, unknown);
		assert.equal((await signIn(origin, unknown, incorrect)).status, 401);
		assert.deepEqual(await attempt(connection, edition.table, unknown),
			{ id: unknownState.id, failures: 1, suspension: null, suspended: false });
		assert.equal((await signIn(origin, unknown, incorrect)).status, 401);
		assert.equal((await signIn(origin, unknown, incorrect)).status, 429);
		const next = await attempt(connection, edition.table, unknown);
		assert.equal(next.id, unknownState.id);
		assert.ok(next.suspension);
		assert.notEqual(next.suspension, unknownState.suspension);

		assert.equal((await stop()).code, 0);
		stop = await start(host);
		await reachThreshold(origin, account.email);
		await expireCooldown(connection, edition.table, account.email);
		const { cookie: returning } = await signIn(origin, account.email, account.replacement);
		assert.ok(returning);
		assert.deepEqual(await attempt(connection, edition.table, account.email),
			{ id: ownerState.id, failures: 0, suspension: null, suspended: false });
		console.log(edition.name + ' Notes passed password suspension, recovery and cooldown');
		await verifyPasswordChange(origin, connection, edition, env, outbox, returning);
		assert.equal((await stop()).code, 0);
		const renewEnv = { ...env, DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE: '1' };
		stop = await start({ ...host, env: renewEnv });
		const { cookie, userId } = await verifyPasswordChange(origin, connection, edition, renewEnv, outbox, returning, true);
		assert.equal((await stop()).code, 0);
		stop = await start({ ...host, env: renewEnv });
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user.id, userId);
	} finally {
		try { await stop?.(); } finally {
			try { await connection?.end(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
		}
	}
}

let admin;
try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root);
	admin = await createConnection(access);
	for (const edition of [
		{
			name: 'TypeScript', cwd: starter, command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'],
			ready: 'DB3 API ready.', migrate: [...cli, 'db:migrate'], table: 'auth_password_login_attempts',
			sessions: 'auth_tokens', resets: 'password_reset_tokens',
			worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'notes-recovery'],
		},
		{
			name: 'Go', cwd: go, command: goBinary, args: ['-role=web'], ready: 'db3 Go Notes ready at',
			migrate: ['-migrate'], worker: ['-recovery-once'], table: 'db3_go_password_login_attempts',
			sessions: 'db3_go_sessions', resets: 'db3_go_password_reset_tokens',
			identityTable: 'notes_members',
		},
		{
			name: 'Rust', cwd: rust, command: rustBinary, args: ['--web'], ready: 'db3 Rust demo ready at',
			migrate: ['--migrate'], worker: ['--recovery-once'], table: 'auth_password_login_attempts',
			sessions: 'auth_tokens', resets: 'password_reset_tokens',
		},
	]) await verifyCompatibilityCase('auth.password-suspension.v1', edition.name, () => exercise(admin, edition));
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
