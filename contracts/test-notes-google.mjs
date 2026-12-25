import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { availablePort, enrollAuthenticator, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { verifyMergedNotes, verifyNotesAccountMerge } from './verify-notes-account-merge.mjs';
import { simulateMergeGoogleButton, verifyNotesBrowserMerge } from './verify-notes-browser-merge.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const withBrowser = options.includes('--browser');
const native = options.filter(option => option !== '--browser');
const [previousFlag, previousGo, previousRust] = native;
assert.ok(goCheckout && rustCheckout && options.length === native.length + Number(withBrowser)
	&& (!native.length || native.length === 3 && previousFlag === '--previous-native' && previousGo && previousRust),
	'Usage: node --import tsx contracts/test-notes-google.mjs GO_CHECKOUT RUST_CHECKOUT [--browser] [--previous-native GO_BINARY RUST_BINARY]');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB URL.');
const base = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && ['127.0.0.1', 'localhost'].includes(base.hostname));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: ts } = typescriptNotesProject();
const identityFixture = JSON.parse(await readFile(new URL('fixtures/notes-identity-v1.json', import.meta.url), 'utf8'));
const providerFixture = JSON.parse(await readFile(new URL('fixtures/notes-providers.json', import.meta.url), 'utf8'));
const firstClient = 'notes-web-fixture.apps.googleusercontent.com';
const secondClient = 'notes-other-fixture.apps.googleusercontent.com';
const hostedDomain = 'workspace.example.test';
const email = 'federated@' + hostedDomain;
const linkedEmail = 'existing@' + hostedDomain;
const reservedEmail = 'reserved@' + hostedDomain;
const picture = 'https://example.test/fixture-avatar.png';
const customPicture = 'https://example.test/account-avatar.png';
const refreshedPicture = 'https://example.test/updated-provider-avatar.png';
const signIn = '/api/auth/sign-in/google';
const providers = '/api/auth/providers';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'notes-fixture', use: 'sig', alg: 'RS256' };
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-google-'));
const user = decodeURIComponent(base.username);
const password = decodeURIComponent(base.password);
const port = Number(base.port || 3306);
let admin;
let keys;
let browser;

/** Exercises fresh and owned provider changes and preserves the last sign-in method under contention. */
async function verifyProviderSettings(origin, edition, schema, otherCookie) {
	const email = 'managed@' + hostedDomain;
	const body = credential({ sub: providerFixture.proofs['new-subject-proof'].subject, email });
	const { cookie: firstCookie } = await request(origin, signIn, 200, { method: 'POST', body });
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie: firstCookie });
	const { data: { providers: [google] } } = await request(origin, providers, 200, { cookie: firstCookie });
	assert.equal(google.provider, 'google');
	const removeGoogle = providers + '/' + google.id;
	const passwordProvider = providers + '/password';
	const passwordBody = { password: providerFixture.newPassword };

	const goStore = edition.name === 'Go' || edition.customIdentity;
	const sessions = goStore ? 'db3_go_sessions' : 'auth_tokens';
	const issuedAt = goStore ? 'issued_at' : 'created_at';
	const [aged] = await admin.query('UPDATE ??.?? SET ??=UTC_TIMESTAMP(3)-INTERVAL ? MINUTE WHERE user_id=?',
		[schema, sessions, issuedAt, providerFixture.staleMinutes, user.id]);
	assert.equal(aged.affectedRows, 1);
	await request(origin, providers, 200, { cookie: firstCookie });
	const stale = await request(origin, passwordProvider, 401, { method: 'POST', cookie: firstCookie, body: passwordBody });
	assert.deepEqual(stale.data, providerFixture.responses.stale);

	const { cookie } = await request(origin, signIn, 200, { method: 'POST', body });
	const missing = await request(origin, removeGoogle, 404, { method: 'DELETE', cookie: otherCookie });
	assert.deepEqual(missing.data, providerFixture.responses.missing);
	const last = await request(origin, removeGoogle, 409, { method: 'DELETE', cookie });
	assert.deepEqual(last.data, providerFixture.responses.last);
	await request(origin, passwordProvider, 403, {
		method: 'POST', cookie, body: passwordBody, requestOrigin: providerFixture.foreignOrigin,
	});
	await request(origin, passwordProvider, 200, { method: 'POST', cookie, body: passwordBody });
	await request(origin, passwordProvider, 409, { method: 'POST', cookie, body: passwordBody });
	await request(origin, '/api/login', 200, { method: 'POST', body: { email, ...passwordBody } });

	const removals = await Promise.all([removeGoogle, passwordProvider].map(async path => {
		const reply = await fetch(origin + path, {
			method: 'DELETE', headers: { Origin: origin, Cookie: cookie }, signal: AbortSignal.timeout(10_000),
		});
		assert.match(reply.headers.get('cache-control') ?? '', /no-store/);
		return { status: reply.status, data: await reply.json() };
	}));
	assert.deepEqual(removals.map(reply => reply.status).sort(), [200, 409]);
	assert.deepEqual(removals.find(reply => reply.status === 409)?.data, providerFixture.responses.last);
	const remaining = await request(origin, providers, 200, { cookie });
	assert.equal(remaining.data.providers.length, 1);
}

/** Signs only synthetic, local test identities using this test's ephemeral key. */
function credential(claims = {}) {
	const now = Math.floor(Date.now() / 1000);
	const payload = {
		iss: 'https://accounts.google.com', sub: 'fixture-google-subject', exp: now + 300, iat: now,
		aud: [firstClient, secondClient], azp: firstClient, hd: hostedDomain, email,
		email_verified: true, name: 'Federated Notes owner', given_name: 'Federated', family_name: 'Owner', locale: 'en', picture,
		...claims,
	};
	const input = [ { alg: 'RS256', kid: jwk.kid }, payload ]
		.map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
	return { credential: input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url') };
}

/** Serves the issuer's public keys and counts requests without observing browser credentials. */
async function keyEndpoint() {
	let requested = 0;
	const server = createServer((incoming, outgoing) => {
		requested++;
		if (incoming.method !== 'GET' || incoming.url !== '/keys') return outgoing.writeHead(404).end();
		outgoing.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' })
			.end(JSON.stringify({ keys: [jwk] }));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		url: 'http://127.0.0.1:' + server.address().port + '/keys',
		/** Returns the number of public-key requests sent by the launchers. */
		count() { return requested; },
		/** Closes only this synthetic issuer's listener and connections. */
		async close() {
			const closed = once(server, 'close');
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}

/** Reads the account and provider storage independently of the intentionally limited Notes JSON. */
async function metadata(edition, schema, userId) {
	const [[account]] = await admin.query(`SELECT name, email, UNIX_TIMESTAMP(email_verified_at) AS verifiedAt,
		avatar_url AS avatar FROM ${schema}.${edition.users} WHERE id=?`, [userId]);
	const [[provider]] = await admin.query(`SELECT id, name, email, UNIX_TIMESTAMP(email_verified_at) AS verifiedAt,
		avatar_url AS avatar, ${edition.profileColumn} AS claims FROM ${schema}.${edition.providerTable}
		WHERE user_id=? AND provider='google'`, [userId]);
	assert.ok(account && provider, 'The owned Google profile is present in the store.');
	if (typeof provider.claims === 'string') provider.claims = JSON.parse(provider.claims);
	return { account, provider };
}

/** Exercises expansion with the previous native executable and preserves its session and provider link. */
async function expandPrevious(edition, env, origin, schema) {
	const older = { ...edition, name: edition.name + ' previous', command: edition.previous, env };
	const current = { ...edition, env };
	const legacyEmail = 'older@' + hostedDomain;
	const originalVerifiedAt = Math.floor(Date.now() / 1000) - 40;
	const ownerProof = { sub: 'previous-subject', email: legacyEmail, name: 'Previous Notes owner', iat: originalVerifiedAt };
	prepare(older.name + ' schema', older.command, older.migration.args, older.cwd, env);
	let stop;
	try {
		stop = await start(older);
		const { cookie } = await request(origin, signIn, 200, { method: 'POST', body: credential(ownerProof) });
		assert.ok(cookie);
		const { id } = (await request(origin, '/api/me', 200, { cookie })).data.user;
		const [link] = (await request(origin, providers, 200, { cookie })).data.providers;
		assert.equal((await stop()).code, 0);
		stop = undefined;

		await assert.rejects(async () => { stop = await start(current); }, /schema|migration/i);
		prepare(edition.name + ' schema expansion', edition.command, edition.migration.args, edition.cwd, env);
		stop = await start(older);
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user.id, id);
		assert.equal((await request(origin, providers, 200, { cookie })).data.providers[0].id, link.id);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		stop = await start(current);
		assert.equal((await request(origin, '/api/me', 200, { cookie })).data.user.id, id);
		const before = await metadata(edition, schema, id);
		assert.equal(before.provider.name, null);
		assert.equal(before.provider.verifiedAt, null);
		assert.equal(before.provider.id, link.id);
		if (edition.name === 'Go') {
			assert.equal(before.account.verifiedAt, null);
			assert.equal(before.account.avatar, null);
		} else {
			assert.equal(Number(before.account.verifiedAt), originalVerifiedAt);
			assert.equal(before.account.avatar, picture);
		}
		const verifiedAt = Math.floor(Date.now() / 1000) - 30;
		const returning = await request(origin, signIn, 200, { method: 'POST', body: credential({
			...ownerProof, email: 'reported@' + hostedDomain, name: 'Updated provider name', iat: verifiedAt,
		}) });
		assert.equal((await request(origin, '/api/me', 200, { cookie: returning.cookie })).data.user.id, id);
		const after = await metadata(edition, schema, id);
		assert.equal(after.account.email, legacyEmail);
		assert.equal(after.account.verifiedAt, before.account.verifiedAt);
		assert.equal(after.provider.id, link.id);
		assert.equal(after.provider.name, 'Updated provider name');
		assert.equal(Number(after.provider.verifiedAt), verifiedAt);
		assert.equal(after.provider.claims.hostedDomain, hostedDomain);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		console.log(edition.name + ' expanded provider metadata and verified previous binary, session and link compatibility');
	} finally { await stop?.(); }
}

/** Uses the ordinary launcher, configured issuer keys, session endpoints and disposable SQL store. */
async function exercise(edition, page) {
	const listenPort = String(await availablePort());
	const apiPort = page && edition.name === 'TypeScript' ? await availablePort() : undefined;
	const origin = 'http://127.0.0.1:' + listenPort;
	const database = new URL(base);
	const schema = 'db3_google_fixture_' + randomBytes(8).toString('hex');
	database.pathname = '/' + schema;
	const directory = resolve(root, edition.name);
	const env = {
		...process.env,
		NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: listenPort, DB3_DEMO_PORT: listenPort,
		DB_CONNECTION: 'mariadb', DATABASE_URL: database.toString(), DB3_DEMO_DATABASE_URL: database.toString(),
		DB3_DATABASE_DSN: user + ':' + password + '@tcp(' + base.hostname + ':' + port + ')/' + schema + '?parseTime=true',
		DB3_DEMO_DATA_ROOT: directory, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_NOTES_IDENTITY_TABLE: edition.customIdentity ? edition.users : '',
		GOOGLE_AUTH_CLIENT_ID: firstClient, GOOGLE_AUTH_CLIENT_IDS: secondClient, GOOGLE_AUTH_HOSTED_DOMAIN: hostedDomain,
		DB3_NOTES_GOOGLE_JWKS_URL: keys.url,
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: resolve(directory, 'notification-outbox'),
		DEMO_ROOM_CODE: 'fixture-studio-room',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '',
		APP_ADMIN_EMAIL: reservedEmail.toUpperCase(),
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
	};
	let output = '';
	const host = {
		...edition, env: apiPort ? { ...env, PORT: String(apiPort) } : env,
		/** Retains recent process output for a failed replacement or shutdown. */
		onOutput(chunk) { output = (output + chunk).slice(-5_000); },
	};
	delete env.DB3_NOTES_FLOW_FILE;
	delete host.env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	let stopVite;
	/** Requires a clean process exit and includes the previous launch's diagnostic tail on failure. */
	async function stopHost() {
		const exit = await stop();
		stop = undefined;
		assert.equal(exit.code, 0, `${edition.name} Notes exited with ${exit.code ?? exit.signal}\n${output}`);
		output = '';
	}

	/** Replaces the web process while keeping the same persisted sessions and application key. */
	async function replaceHost(overrides = {}) {
		await stopHost();
		stop = await start({ ...host, env: { ...host.env, ...overrides } });
	}
	try {
		if (edition.previous) await expandPrevious(edition, env, origin, schema);
		else prepare(edition.name + ' schema', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		const before = keys.count();
		stop = await start(host);
		if (apiPort) {
			stopVite = await start({ name: 'Notes merge Vite', command: process.execPath, cwd: edition.cwd, ready: 'Local:',
				args: ['../../node_modules/vite/bin/vite.js', '--configLoader', 'runner', '--port', listenPort, '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(apiPort) } });
		}
		assert.equal((await request(origin, '/api/config', 200)).data.googleClientId, firstClient);
		const rejectedOrigin = await request(origin, signIn, 403, { method: 'POST', body: credential(), requestOrigin: 'https://other.example.test' });
		assert.equal(rejectedOrigin.cookie, undefined);

		const firstProofAt = Math.floor(Date.now() / 1000) - 20;
		const signedIn = await request(origin, signIn, 200, { method: 'POST', body: credential({ iat: firstProofAt }) });
		assert.ok(signedIn.cookie);
		assert.match(signedIn.headers.get('set-cookie'), /HttpOnly/i);
		const first = (await request(origin, '/api/me', 200, { cookie: signedIn.cookie })).data.user;
		assert.equal(first.email, email);
		assert.ok(first.id);
		const passwordChange = await request(origin, '/api/account/password', 401, {
			method: 'POST', cookie: signedIn.cookie, body: {
				currentPassword: 'Unused synthetic current password !',
				password: 'Replacement needs an existing password !',
			},
		});
		assert.equal(passwordChange.cookie, undefined);
		assert.deepEqual((await request(origin, providers, 200, { cookie: signedIn.cookie })).data.providers.map(row => row.provider), ['google']);
		const [[createdIdentity]] = await admin.query('SELECT notes_lifecycle_stage FROM ??.?? WHERE id=?', [schema, edition.users, first.id]);
		assert.equal(createdIdentity.notes_lifecycle_stage, identityFixture.initialStage);
		assert.deepEqual((await request(origin, '/api/account/preferences', 200, { cookie: signedIn.cookie })).data, identityFixture.initialPreferences);
		const initial = await metadata(edition, schema, first.id);
		assert.equal(Number(initial.account.verifiedAt), firstProofAt);
		assert.equal(initial.account.avatar, picture);
		assert.equal(Number(initial.provider.verifiedAt), firstProofAt);
		assert.equal(initial.provider.name, 'Federated Notes owner');
		assert.deepEqual(initial.provider.claims, {
			emailVerified: true, hostedDomain, givenName: 'Federated', familyName: 'Owner', locale: 'en',
		});
		await admin.query(`UPDATE ${schema}.${edition.users} SET avatar_url=? WHERE id=?`, [customPicture, first.id]);
		const updatedEmail = 'renamed@' + hostedDomain;
		const returning = await request(origin, signIn, 200, { method: 'POST', body: credential({
			email: updatedEmail, email_verified: false, name: 'Updated provider name', picture: refreshedPicture,
		}) });
		const returningUser = (await request(origin, '/api/me', 200, { cookie: returning.cookie })).data.user;
		assert.equal(returningUser.id, first.id);
		assert.equal(returningUser.email, email);
		const refreshed = await metadata(edition, schema, first.id);
		assert.deepEqual(refreshed.account, { ...initial.account, avatar: customPicture });
		assert.equal(refreshed.provider.id, initial.provider.id);
		assert.equal(refreshed.provider.verifiedAt, null);
		assert.equal(refreshed.provider.name, 'Updated provider name');
		assert.equal(refreshed.provider.claims.emailVerified, false);
		const linked = (await request(origin, providers, 200, { cookie: returning.cookie })).data.providers[0];
		assert.deepEqual(Object.keys(linked).sort(), ['avatarUrl', 'email', 'id', 'label', 'provider']);
		assert.equal(linked.email, updatedEmail);
		assert.equal(linked.label, 'Google: ' + updatedEmail);
		assert.equal(linked.avatarUrl, refreshedPicture);

		const collision = await request(origin, signIn, 409, { method: 'POST', body: credential({ sub: 'different-subject' }) });
		assert.equal(collision.cookie, undefined);
		for (const claims of [
			{ aud: [firstClient, 'untrusted-client'] }, { azp: 'untrusted-client' },
			{ iss: 'https://other.example.test' }, { exp: Math.floor(Date.now() / 1000) - 180 },
			{ hd: 'elsewhere.example.test' },
		]) {
			const denied = await request(origin, signIn, 401, { method: 'POST', body: credential(claims) });
			assert.equal(denied.cookie, undefined);
		}
		const owner = await request(origin, '/api/register', 201, { method: 'POST', body: {
			name: 'Password Notes owner', email: linkedEmail, password: 'Synthetic fixture owner password 8!',
		} });
		const ownerId = (await request(origin, '/api/me', 200, { cookie: owner.cookie })).data.user.id;
		const occupied = await request(origin, providers + '/google', 409, {
			method: 'POST', body: credential({ email: 'unaccepted-change@' + hostedDomain }), cookie: owner.cookie,
		});
		assert.equal(occupied.cookie, undefined);
		assert.deepEqual(await metadata(edition, schema, first.id), refreshed);
		const browserProof = credential({ sub: 'fixture-linked-subject', aud: firstClient, email: linkedEmail });
		await request(origin, providers + '/google', 200, { method: 'POST', body: browserProof, cookie: owner.cookie });
		const passwordAccount = await metadata(edition, schema, ownerId);
		assert.equal(passwordAccount.account.verifiedAt, null);
		assert.equal(passwordAccount.account.avatar, null);
		assert.ok(Number(passwordAccount.provider.verifiedAt) > 0);
		const code = await enrollAuthenticator(origin, owner.cookie);
		const pending = await request(origin, signIn, 200, { method: 'POST', body: browserProof });
		assert.equal(pending.cookie, undefined);
		assert.equal(typeof pending.data.twoFactor, 'string');
		const complete = await request(origin, '/api/login/two-factor', 200, {
			method: 'POST', body: { challenge: pending.data.twoFactor, code },
		});
		assert.equal((await request(origin, '/api/me', 200, { cookie: complete.cookie })).data.user.id, ownerId);
		const completed = await metadata(edition, schema, ownerId);
		assert.equal(completed.account.verifiedAt, null);
		assert.equal(completed.account.avatar, picture);
		assert.equal(keys.count() - before, 1, 'The edition reuses a fresh signing-key set.');
		const merged = await verifyNotesAccountMerge(origin, edition.customIdentity ? 'Go' : edition.name, admin, schema, {
			source: complete.cookie, sourceId: ownerId, stale: owner.cookie, other: returning.cookie, challenge: pending.data.twoFactor,
		});
		await replaceHost();
		await verifyMergedNotes(origin, merged);
		const afterMerge = await request(origin, signIn, 200, { method: 'POST', body: browserProof });
		assert.ok(afterMerge.cookie);
		assert.equal((await request(origin, '/api/me', 200, { cookie: afterMerge.cookie })).data.user.id, merged.original.id);
		const mergedLinks = (await request(origin, providers, 200, { cookie: afterMerge.cookie })).data.providers;
		const providerCalls = keys.count();
		await replaceHost({
			GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '', GOOGLE_AUTH_HOSTED_DOMAIN: '', DB3_NOTES_GOOGLE_JWKS_URL: '',
		});
		assert.equal((await request(origin, '/api/config', 200)).data.googleClientId, '');
		assert.equal((await request(origin, signIn, 404, { method: 'POST', body: browserProof })).cookie, undefined);
		assert.equal(keys.count(), providerCalls);
		assert.equal((await request(origin, '/api/me', 200, { cookie: afterMerge.cookie })).data.user.id, merged.original.id);
		assert.deepEqual((await request(origin, providers, 200, { cookie: afterMerge.cookie })).data.providers, mergedLinks);
		await replaceHost();
		const reenabled = await request(origin, signIn, 200, { method: 'POST', body: browserProof });
		assert.equal((await request(origin, '/api/me', 200, { cookie: reenabled.cookie })).data.user.id, merged.original.id);
		assert.deepEqual((await request(origin, providers, 200, { cookie: reenabled.cookie })).data.providers, mergedLinks);

		const rejectedProviderEnrollment = await request(origin, signIn, 401, {
			method: 'POST', body: credential({ sub: 'fixture-reserved-subject', email: reservedEmail }),
		});
		assert.equal(rejectedProviderEnrollment.cookie, undefined);
		const rejectedPasswordEnrollment = await request(origin, '/api/register', 403, {
			method: 'POST', body: {
				name: 'Reserved Notes address', email: reservedEmail, password: 'Synthetic fixture password 8!',
			},
		});
		assert.equal(rejectedPasswordEnrollment.cookie, undefined);
		const [[reservedAccounts]] = await admin.query('SELECT COUNT(*) AS total FROM ??.?? WHERE email=?', [schema, edition.users, reservedEmail]);
		assert.equal(Number(reservedAccounts.total), 0);
		const existingLink = await request(origin, signIn, 200, {
			method: 'POST', body: credential({ email: reservedEmail }),
		});
		assert.deepEqual((await request(origin, '/api/me', 200, { cookie: existingLink.cookie })).data.user, returningUser);

		await verifyProviderSettings(origin, edition, schema, afterMerge.cookie);
		await verifyNotesBrowserMerge(origin, credential, replaceHost, page);
		await stopHost();
		console.log(edition.name + ' verified signed Google identity, provider configuration across restart, source MFA, Notes merge and session-bound settings' + (page ? ' in the browser' : ' over HTTP'));
	} finally {
		try { await stopVite?.(); } finally {
			try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
		}
	}
}

try {
	admin = await createConnection({ host: base.hostname, port, user, password, connectTimeout: 5000 });
	await admin.query("SET time_zone='+00:00'");
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root, { rustDefaults: withBrowser });
	keys = await keyEndpoint();
	let page;
	if (withBrowser) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-merge-browser'), {
			headless: true, viewport: { width: 420, height: 840 },
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(15_000);
		await simulateMergeGoogleButton(page, credential);
	}
	const typescript = { name: 'TypeScript', command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'], cwd: ts,
		users: 'users', providerTable: 'auth_providers', profileColumn: 'profile_json',
		ready: 'DB3 API ready.', migration: { command: 'npm', args: ['run', 'db:migrate'] } };
	const goEdition = { name: 'Go', command: goBinary, args: ['-role=web'], cwd: go,
		previous: previousGo && resolve(previousGo), users: 'db3_go_users', providerTable: 'db3_go_auth_providers', profileColumn: 'profile_json',
		ready: 'db3 Go Notes ready at', migration: { args: ['-migrate'] } };
	const rustEdition = { name: 'Rust', command: rustBinary, args: ['--web'], cwd: rust,
		previous: previousRust && resolve(previousRust), users: 'users', providerTable: 'auth_providers', profileColumn: 'profile',
		ready: 'db3 Rust demo ready at', migration: { args: ['--migrate'] } };
	for (const edition of [typescript, goEdition, rustEdition]) {
		await verifyCompatibilityCase('auth.provider-identity.v1', edition.name, async () => {
			await exercise(edition, page);
			if (edition === goEdition) {
				await exercise({ ...edition, name: 'Go with a custom account table', users: 'notes_members', customIdentity: true, previous: undefined });
			}
		});
	}
} finally {
	try { await browser?.close(); } finally {
		try { await keys?.close(); } finally {
			try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
		}
	}
}
