import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { availablePort, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || options.length === 1 && options[0] === '--browser'),
	'Usage: node --import tsx contracts/test-notes-sessions.mjs GO_CHECKOUT RUST_CHECKOUT [--browser]');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const base = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && ['127.0.0.1', 'localhost'].includes(base.hostname));
const port = Number(base.port || 3306);
const username = decodeURIComponent(base.username);
const password = decodeURIComponent(base.password);
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-sessions-v1.json', import.meta.url), 'utf8'));
const identityFixture = JSON.parse(await readFile(new URL('fixtures/notes-identity-v1.json', import.meta.url), 'utf8'));
const devices = fixture.devices;
const credentials = { email: 'owner@example.test', password: 'Synthetic notes session password 4!' };
const browserReplacement = 'Synthetic browser replacement password 6!';
const guest = { email: 'other@example.test', password: 'Synthetic notes different owner 4!' };
const path = '/api/account/sessions';
const preferencesPath = '/api/account/preferences';
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: ts } = typescriptNotesProject();
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-sessions-'));
const admin = await createConnection({ host: base.hostname, port, user: username, password, connectTimeout: 5000 })
	.catch(async error => { await rm(root, { recursive: true, force: true }); throw error; });
let browser;

/** Registers or signs in to Notes from one synthetic device and retains only its cookie for the test. */
async function signIn(origin, device, body, register = false) {
	const route = register ? '/api/register' : '/api/login';
	const result = await request(origin, route, register ? 201 : 200, { method: 'POST', body, userAgent: device.userAgent });
	assert.ok(result.cookie, 'Sign-in issued a session cookie.');
	assert.match(result.headers.get('set-cookie'), /; HttpOnly/i);
	return result.cookie;
}

/** Verifies the safe projection and returns the account's active sessions. */
async function inventory(origin, cookie) {
	const { data, headers } = await request(origin, path, 200, { cookie });
	assert.equal(headers.get('cache-control'), 'private, no-store');
	assert.equal(data.sessions.filter(session => session.current).length, 1);
	for (const session of data.sessions) {
		assert.deepEqual(Object.keys(session).sort(), [...fixture.sessionFields].sort());
		assert.match(session.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
		assert.equal(session.name, null);
		assert.equal(session.location, null);
		assert.ok(session.ipAddress === null || isIP(session.ipAddress));
		for (const key of ['expiresAt', 'lastUsedAt', 'createdAt']) {
			if (session[key] !== null) assert.equal(new Date(session[key]).toISOString(), session[key]);
		}
		if (session.current) assert.ok(session.lastUsedAt && session.ipAddress, 'Authentication records usage of the current cookie.');
	}
	return data.sessions;
}

/** Compares browser metadata using the same input and expectations for every edition. */
function checkDevice(row, expected, current) {
	assert.ok(row, 'The device appears in the account inventory.');
	for (const key of ['browser', 'operatingSystem', 'device', 'label']) assert.equal(row[key], expected[key], key);
	assert.ok(row.createdAt && row.expiresAt);
	assert.equal(row.current, current);
}

/** Removes a session by ID using only the caller's ordinary browser cookie. */
function revoke(origin, cookie, id, expected, requestOrigin = origin) {
	return request(origin, path + '/' + encodeURIComponent(id) + '/revoke', expected, { method: 'POST', cookie, requestOrigin });
}

/** Exercises an old Go writer's original columns and an old Go reader's expiry check. */
async function checkLegacyGo(origin, schema, ownerCookie) {
	const owner = await request(origin, '/api/me', 200, { cookie: ownerCookie });
	const token = randomBytes(32).toString('base64url');
	const digest = createHash('sha256').update(token).digest();
	const table = schema + '.db3_go_sessions';
	await admin.execute(`INSERT INTO ${table} (token_digest,user_id,expires_at) VALUES (?,?,TIMESTAMPADD(DAY, 1, UTC_TIMESTAMP(6)))`, [digest, owner.data.user.id]);
	const withoutID = await inventory(origin, ownerCookie);
	const legacy = withoutID.find(session => !session.current && session.createdAt === null);
	assert.ok(legacy && legacy.label === 'Unknown device', 'The legacy row received a display ID when first listed.');
	const oldCookie = ownerCookie.split('=')[0] + '=' + token;
	assert.equal((await inventory(origin, oldCookie)).find(session => session.current).id, legacy.id);
	await revoke(origin, ownerCookie, legacy.id, 200);
	const [[stored]] = await admin.execute(`SELECT revoked_at IS NOT NULL AS revoked, expires_at > UTC_TIMESTAMP(6) AS old_reader_accepts FROM ${table} WHERE token_digest=?`, [digest]);
	assert.equal(stored.revoked, 1);
	assert.equal(stored.old_reader_accepts, 0);
	await request(origin, '/api/notes', 401, { cookie: oldCookie });
}

/** Verifies the shared settings flow in the one owned browser tab. */
async function checkBrowser(page, origin) {
	await page.context().clearCookies();
	const cookie = await signIn(origin, devices.laptop, credentials);
	const other = await signIn(origin, devices.phone, credentials);
	const index = cookie.indexOf('=');
	await page.context().addCookies([{ name: cookie.slice(0, index), value: cookie.slice(index + 1), url: origin, httpOnly: true, sameSite: 'Lax' }]);
	await page.goto(origin);
	const [navigation] = await Promise.all([
		page.waitForResponse(origin + '/auth/sessions.html'),
		page.getByRole('link', { name: 'Signed-in devices', exact: true }).click(),
	]);
	assert.equal(navigation.headers()['content-security-policy'], "frame-ancestors 'none'");
	await page.getByRole('heading', { name: 'Chrome (macOS) · This device' }).waitFor();
	await page.getByRole('button', { name: 'Sign out of Safari (iOS)', exact: true }).click();
	await page.getByText('Device signed out.', { exact: true }).waitFor();
	await page.getByRole('heading', { name: 'Safari (iOS)' }).waitFor({ state: 'detached' });
	await request(origin, '/api/notes', 401, { cookie: other });
	await page.getByRole('button', { name: 'Sign out everywhere' }).click();
	await page.getByText('Signed out everywhere.', { exact: true }).waitFor();
	assert.equal((await page.context().cookies(origin)).some(entry => entry.name === cookie.slice(0, index)), false);
	await request(origin, '/api/notes', 401, { cookie });
	await checkPasswordForm(page, origin, credentials, browserReplacement, false);
}

/** Submits the shared password form and checks browser and server session revocation. */
async function checkPasswordForm(page, origin, current, replacement, renew) {
	const cookie = await signIn(origin, devices.laptop, current);
	const olderDevice = await signIn(origin, devices.phone, current);
	const index = cookie.indexOf('=');
	const name = cookie.slice(0, index);
	await page.context().addCookies([{ name, value: cookie.slice(index + 1), url: origin, httpOnly: true, sameSite: 'Lax' }]);
	await page.reload();
	const form = page.getByRole('form', { name: 'Change password' });
	await page.getByText(renew ? 'Changing your password signs out your other devices.'
		: 'Changing your password signs you out on every device.', { exact: true }).waitFor();
	await form.getByLabel('Current password', { exact: true }).fill('Incorrect synthetic password 6!');
	await form.getByLabel('New password', { exact: true }).fill(replacement);
	await form.getByRole('button', { name: 'Change password', exact: true }).click();
	await page.getByText('Current password is incorrect.', { exact: true }).waitFor();
	await request(origin, '/api/notes', 200, { cookie });
	await form.getByLabel('Current password', { exact: true }).fill(current.password);
	await form.getByRole('button', { name: 'Change password', exact: true }).click();
	const status = renew ? 'Password changed. Other devices were signed out.' : 'Password changed. Sign in again.';
	await page.getByText(status, { exact: true }).waitFor();
	const active = (await page.context().cookies(origin)).find(entry => entry.name === name);
	if (renew) {
		assert.ok(active && active.value !== cookie.slice(index + 1));
		assert.equal((await inventory(origin, name + '=' + active.value)).length, 1);
		await form.getByRole('button', { name: 'Change password', exact: true }).waitFor();
	} else {
		await form.waitFor({ state: 'hidden' });
		assert.equal(active, undefined);
	}
	for (const oldCookie of [cookie, olderDevice]) {
		await request(origin, '/api/notes', 401, { cookie: oldCookie });
	}
	assert.ok(await signIn(origin, devices.laptop, { ...credentials, password: replacement }));
}

/** Exercises scoped identity persistence and verifies the registration-only lifecycle field. */
async function checkIdentity(origin, schema, identityTable, owner, other) {
	assert.equal(identityFixture.version, 1);
	await request(origin, preferencesPath, 401);
	await request(origin, preferencesPath, 401, { method: 'POST', body: { noteView: 'grid' } });
	const { user } = (await request(origin, '/api/me', 200, { cookie: owner })).data;
	assert.deepEqual(Object.keys(user).sort(), ['email', 'id', 'name']);
	const [[created]] = await admin.query('SELECT notes_view,notes_lifecycle_stage FROM ??.?? WHERE id=?', [schema, identityTable, user.id]);
	assert.deepEqual(created, { notes_view: null, notes_lifecycle_stage: identityFixture.initialStage });
	assert.deepEqual((await request(origin, preferencesPath, 200, { cookie: owner })).data, identityFixture.initialPreferences);
	for (const body of identityFixture.rejectedChanges) {
		await request(origin, preferencesPath, 400, { method: 'POST', body, cookie: owner });
	}
	const body = identityFixture.updatedPreferences.preferences;
	await request(origin, preferencesPath, 403, { method: 'POST', body, cookie: owner, requestOrigin: 'https://elsewhere.example.test' });
	assert.deepEqual((await request(origin, preferencesPath, 200, { cookie: owner })).data, identityFixture.initialPreferences);
	await admin.query('UPDATE ??.?? SET notes_lifecycle_stage=NULL WHERE id=?', [schema, identityTable, user.id]);
	const replies = await Promise.all([owner, owner].map(cookie => request(origin, preferencesPath, 200, { method: 'POST', body, cookie })));
	for (const reply of replies) assert.deepEqual(reply.data, identityFixture.updatedPreferences);
	const [[saved]] = await admin.query('SELECT notes_view,notes_lifecycle_stage FROM ??.?? WHERE id=?', [schema, identityTable, user.id]);
	assert.deepEqual(saved, { notes_view: body.noteView, notes_lifecycle_stage: null });
	assert.deepEqual((await request(origin, preferencesPath, 200, { cookie: other })).data, identityFixture.initialPreferences);
}

/** Verifies that Notes and every account-owned Auth table reference the alternate identity after migration. */
async function checkIdentityBinding(edition, env, schema, origin, owner, other) {
	prepare('Go custom identity schema admission', edition.command, ['-migrate-check'], edition.cwd, env);
	const snapshot = spawnSync(edition.command, ['-schema-snapshot'], {
		cwd: edition.cwd, env: { ...env, DB3_DATABASE_DSN: '', DATABASE_URL: '' }, encoding: 'utf8', timeout: 10_000,
	});
	assert.equal(snapshot.status, 0, snapshot.stderr || snapshot.error?.message);
	const [notes] = JSON.parse(snapshot.stdout).tables;
	assert.equal(notes.foreignKeys.find(key => key.column === 'owner_id').targetTable, edition.identities);

	const [references] = await admin.query(`SELECT TABLE_NAME AS name, REFERENCED_TABLE_NAME AS target
		FROM information_schema.KEY_COLUMN_USAGE
		WHERE TABLE_SCHEMA=? AND REFERENCED_TABLE_NAME=? ORDER BY TABLE_NAME`, [schema, edition.identities]);
	assert.deepEqual(references.map(row => row.name), [
		'db3_go_auth_providers', 'db3_go_notes', 'db3_go_passkeys', 'db3_go_password_reset_tokens', 'db3_go_sessions', 'db3_go_two_factor',
	]);
	const { data: { note } } = await request(origin, '/api/notes', 201, {
		method: 'POST', cookie: owner, body: { title: 'Note with a custom account table', body: 'Owned by one signed-in account.' },
	});
	const notePath = '/api/notes/' + note.id;
	await request(origin, notePath, 404, { cookie: other });

	const rebound = spawnSync(edition.command, ['-migrate'], {
		cwd: edition.cwd, env: { ...env, DB3_NOTES_IDENTITY_TABLE: '' }, encoding: 'utf8', timeout: 20_000,
	});
	assert.equal(rebound.status, 1, rebound.stderr || rebound.error?.message);
	assert.match(rebound.stderr, /incompatible migration history/);
	const [[defaultTable]] = await admin.query(`SELECT COUNT(*) AS count FROM information_schema.TABLES
		WHERE TABLE_SCHEMA=? AND TABLE_NAME='db3_go_users'`, [schema]);
	assert.equal(Number(defaultTable.count), 0, 'A refused rebind creates no second account table.');
	assert.deepEqual((await request(origin, notePath, 200, { cookie: owner })).data.note, note);
}

/** Runs the same owner, expiry, concurrency and restart cases through one real Notes application. */
async function exercise(edition, page) {
	const origin = 'http://127.0.0.1:' + await availablePort();
	const vitePort = page && edition.name === 'TypeScript' ? await availablePort() : undefined;
	const schema = 'db3_notes_sessions_' + randomBytes(8).toString('hex');
	const directory = resolve(root, edition.name);
	const database = new URL(base);
	database.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: new URL(origin).port,
		DB_CONNECTION: 'mariadb', DATABASE_URL: database.toString(), DB3_DEMO_DATABASE_URL: database.toString(),
		DB3_DATABASE_DSN: username + ':' + password + '@tcp(' + base.hostname + ':' + port + ')/' + schema + '?parseTime=true',
		DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: new URL(origin).port, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_NOTES_IDENTITY_TABLE: edition.customIdentity ? edition.identities : '',
		DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE: '',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const host = { ...edition, env: vitePort ? { ...env, PORT: String(vitePort) } : env };
	let stop;
	let stopVite;
	await admin.query('CREATE DATABASE ' + schema);
	try {
		prepare(edition.name + ' Notes migration', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start(host);
		if (vitePort) {
			stopVite = await start({ name: 'Notes Vite', command: process.execPath, cwd: edition.cwd, ready: 'Local:',
				args: ['../../node_modules/vite/bin/vite.js', '--configLoader', 'runner', '--port', env.PORT, '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(vitePort) } });
		}
		await request(origin, path, 401);
		const owner = await signIn(origin, devices.laptop, { name: 'Owner', ...credentials }, true);
		const phone = await signIn(origin, devices.phone, credentials);
		const desktop = await signIn(origin, devices.desktop, credentials);
		const other = await signIn(origin, devices.laptop, { name: 'Other account', ...guest }, true);
		await checkIdentity(origin, schema, edition.identities, owner, other);
		if (edition.customIdentity) await checkIdentityBinding(edition, env, schema, origin, owner, other);
		const sessions = await inventory(origin, owner);
		assert.equal(sessions.length, 3);
		if (edition.name === 'Rust') {
			// Recreate the legacy expiry type before invoking the ordinary Notes migration role.
			assert.equal((await stop()).code, 0);
			stop = undefined;
			await admin.query("SET time_zone = '+00:00'");
			await admin.query('ALTER TABLE ??.?? MODIFY COLUMN expires_at TIMESTAMP(3) NULL', [schema, edition.table]);
			prepare('Rust Notes bearer deadline expansion', edition.command, edition.migration.args, edition.cwd, env);
			const [[column]] = await admin.query(`SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
				WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME='expires_at'`, [schema, edition.table]);
			assert.equal(column.type, 'datetime(3)');
			stop = await start(host);
			const restored = await inventory(origin, owner);
			assert.deepEqual(restored.map(session => [session.id, session.expiresAt]),
				sessions.map(session => [session.id, session.expiresAt]));
			console.log('Rust Notes preserved active session deadlines through the release migration.');
		}
		const [first, mobile, expiring] = ['Chrome', 'Safari', 'Edge'].map(browser => sessions.find(session => session.browser === browser));
		checkDevice(first, devices.laptop, true);
		checkDevice(mobile, devices.phone, false);
		checkDevice(expiring, devices.desktop, false);
		assert.notEqual(first.id, owner.slice(owner.indexOf('=') + 1));
		const phoneInventory = await inventory(origin, phone);
		assert.equal(phoneInventory.find(session => session.current).id, mobile.id);
		const otherInventory = await inventory(origin, other);
		assert.equal(otherInventory.length, 1);
		const unrelatedId = otherInventory[0].id;
		await revoke(origin, owner, unrelatedId, 404);
		await revoke(origin, owner, first.id, 400);
		await revoke(origin, owner, mobile.id, 403, 'https://elsewhere.example.test');
		if (edition.name === 'Go') await checkLegacyGo(origin, schema, owner);

		const { table, idColumn } = edition;
		const [updated] = await admin.execute(`UPDATE ${schema}.${table} SET expires_at=TIMESTAMPADD(SECOND, -5, UTC_TIMESTAMP()) WHERE ${idColumn}=?`, [expiring.id]);
		assert.equal(updated.affectedRows, 1);
		await request(origin, '/api/notes', 401, { cookie: desktop });
		await revoke(origin, owner, expiring.id, 404);

		const competing = await Promise.all([0, 1].map(() => fetch(origin + path + '/' + mobile.id + '/revoke', {
			method: 'POST', headers: { origin, cookie: owner }, signal: AbortSignal.timeout(12_000),
		})));
		assert.deepEqual(competing.map(reply => reply.status).sort(), [200, 404], 'Exactly one request changed the same active session.');
		assert.deepEqual(await competing.find(reply => reply.ok).json(), { ok: true });
		await competing.find(reply => !reply.ok).arrayBuffer();
		await request(origin, '/api/notes', 401, { cookie: phone });
		assert.deepEqual((await inventory(origin, owner)).map(session => session.id), [first.id]);
		const all = await request(origin, path + '/revoke-all', 200, { method: 'POST', cookie: owner });
		assert.deepEqual(all.data, { revoked: 2 }, 'The current and previously expired session each transition once.');
		assert.match(all.cookie, /^[^=]+=$/);
		assert.match(all.headers.get('set-cookie'), /; (?:Max-Age=0|Expires=Thu, 01 Jan 1970)/i);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		stop = await start(host);
		for (const cookie of [owner, phone, desktop]) {
			await request(origin, path, 401, { cookie });
			await request(origin, '/api/notes', 401, { cookie });
		}
		assert.equal((await inventory(origin, other)).find(session => session.current).id, unrelatedId);
		const returning = await signIn(origin, devices.laptop, credentials);
		assert.deepEqual((await request(origin, preferencesPath, 200, { cookie: returning })).data, identityFixture.updatedPreferences);
		if (page) {
			await checkBrowser(page, origin);
			assert.equal((await stop()).code, 0);
			stop = undefined;
			stop = await start({ ...host, env: { ...host.env, DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE: '1' } });
			await checkPasswordForm(page, origin, { ...credentials, password: browserReplacement }, credentials.password, true);
		} else await inventory(origin, returning);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		console.log(edition.name + ' Notes identity fields, device inventory and durable revocation passed' + (page ? ' in HTTP and Chrome.' : '.'));
	} finally {
		try { await stopVite?.(); } finally {
			try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
		}
	}
}

try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root, { rustDefaults: options.includes('--browser') });
	let page;
	if (options.length) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-sessions-chrome'), {
			channel: 'chrome', headless: true, viewport: { width: 390, height: 844 },
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(15_000);
	}
	const editions = [
		{ name: 'TypeScript', command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'], cwd: ts,
			ready: 'DB3 API ready.', migration: { command: 'npm', args: ['run', 'db:migrate'] }, table: 'auth_tokens', idColumn: 'id', identities: 'users' },
		{ name: 'Go', command: goBinary, args: ['-role=web'], cwd: go,
			ready: 'db3 Go Notes ready at', migration: { args: ['-migrate'] }, table: 'db3_go_sessions', idColumn: 'session_id', identities: 'db3_go_users' },
		{ name: 'Rust', command: rustBinary, args: ['--web'], cwd: rust,
			ready: 'db3 Rust demo ready at', migration: { args: ['--migrate'] }, table: 'auth_tokens', idColumn: 'id', identities: 'users' },
	];
	for (const edition of editions) {
		await verifyCompatibilityCase('auth.devices-and-expiry.v1', edition.name, async () => {
			await exercise(edition, page);
			if (edition.name === 'Go') {
				await exercise({ ...edition, name: 'Go with a custom account table', identities: 'notes_members', customIdentity: true });
			}
		});
	}
} finally {
	try { await browser?.close(); } finally {
		try { await admin.end(); } finally { await rm(root, { recursive: true, force: true }); }
	}
}
