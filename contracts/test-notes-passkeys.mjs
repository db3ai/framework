import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { TestPasskey } from '@db3.ai/app/auth/test/passkey';
import { availablePort, enrollAuthenticator, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { createProject } from '../packages/create/src/createProject.mjs';
import { createNativeProject } from '../packages/create/src/createNativeProject.mjs';
import { buildPackagedGo, installTypeScriptPackages } from './native/workflow-projects.mjs';

const settingsPath = '/api/account/passkeys';
const signInPath = '/api/login/passkey';
const password = 'Notes passkey fixture 1!';
const caseId = 'auth.notes-passkeys.v1';
const args = process.argv.slice(2);
const flags = args.filter(arg => arg.startsWith('--'));
const checkouts = args.filter(arg => !arg.startsWith('--'));
assert.ok(flags.every(flag => ['--installed', '--browser', '--go', '--rust'].includes(flag)), 'Select one edition and optional --installed or --browser.');
assert.ok(!(flags.includes('--go') && flags.includes('--rust')), 'Select one edition.');
assert.ok(checkouts.length === 0 || checkouts.length === 2 && !flags.some(flag => flag !== '--browser'), 'Supply both native checkouts for an all-edition run.');
const editions = checkouts.length ? ['TypeScript', 'Go', 'Rust'] : [flags.includes('--rust') ? 'Rust' : flags.includes('--go') ? 'Go' : 'TypeScript'];
const exec = promisify(execFile);

/** Runs a package tool with its standard working directory and returns its receipt. */
async function run(command, args, cwd, env) {
	const { stdout } = await exec(command, args, { cwd, env, timeout: command === 'cargo' ? 1_200_000 : 120_000, maxBuffer: 8 * 1024 * 1024 });
	return stdout;
}

/** Selects the edition's normal launcher or an independently generated consumer. */
async function notesProject(edition, scratch, env) {
	if (edition === 'Go') {
		const cwd = resolve(checkouts[0] ?? process.env.DB3_GO_CHECKOUT ?? fileURLToPath(new URL('../../go/', import.meta.url)));
		const roles = { migration: ['-migrate'], web: ['-role=web'], ready: 'db3 Go Notes ready at' };
		if (flags.includes('--installed')) return { ...await packagedGoNotes(cwd, scratch, env), ...roles };
		const command = process.env.DB3_GO_NOTES_BIN ?? join(scratch, 'db3-go-notes');
		if (!process.env.DB3_GO_NOTES_BIN) prepare('Go Notes build', 'go', ['build', '-mod=readonly', '-o', command, './cmd/db3-notes'], cwd, env);
		return { cwd, command, ...roles };
	}
	if (edition === 'Rust') {
		const cwd = resolve(checkouts[1] ?? process.env.DB3_RUST_CHECKOUT ?? fileURLToPath(new URL('../../rust/', import.meta.url)));
		const roles = { migration: ['--migrate'], web: ['--web'], ready: 'db3 Rust demo ready at' };
		if (flags.includes('--installed')) return { ...await packagedRustNotes(cwd, scratch, env), ...roles };
		const command = process.env.DB3_RUST_NOTES_BIN ?? await buildRustNotes(cwd, scratch, env);
		return { cwd, command, ...roles };
	}
	const roles = { web: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' };
	const source = typescriptNotesProject();
	if (!flags.includes('--installed')) return { ...source, ...roles, migration: [...source.prefix, 'db:migrate'] };
	const root = fileURLToPath(new URL('../', import.meta.url));
	const cwd = await createProject(join(scratch, 'packaged-notes'));
	const artifacts = await installTypeScriptPackages(root, cwd, scratch, env, run);
	console.log('NOTES_PASSKEY_PACKAGES ' + JSON.stringify(artifacts));
	return { cwd, command: process.execPath, ...roles, migration: [join(cwd, 'node_modules/@db3.ai/app/bin/db3.mjs'), 'db:migrate'] };
}

/** Builds Go Notes through a fresh local module proxy and records its actual framework zip. */
async function packagedGoNotes(go, scratch, env) {
	const typescript = fileURLToPath(new URL('../', import.meta.url));
	const rust = resolve(env.DB3_RUST_CHECKOUT ?? fileURLToPath(new URL('../../rust/', import.meta.url)));
	const release = join(scratch, 'native-release');
	await run(process.execPath, ['contracts/stage-native-editions.mjs', go, rust, release], typescript, env);
	const manifest = JSON.parse(await readFile(join(release, 'release.json'), 'utf8'));
	const project = await createNativeProject(join(scratch, 'packaged-go-notes'), 'go', release);
	const binary = join(scratch, 'packaged-go-passkeys');
	await buildPackagedGo(project, manifest.version, binary, env, run);
	const moduleZip = `framework-preview/go-proxy/github.com/db3ai/framework-go/@v/v${manifest.version}.zip`;
	const sha256 = createHash('sha256').update(await readFile(join(project, moduleZip))).digest('hex');
	assert.equal(sha256, manifest.editions.go.files[moduleZip]);
	console.log('NOTES_PASSKEY_GO_PACKAGE ' + JSON.stringify({ version: manifest.version, sha256 }));
	return { cwd: project, command: binary };
}

/** Compiles the native app and retains an exact binary for a fixture's replacement host. */
async function buildRustNotes(cwd, scratch, env) {
	const target = resolve(cwd, env.CARGO_TARGET_DIR ?? join(scratch, 'rust-target'));
	const features = flags.includes('--browser') ? 'passkeys,vue-ssr' : 'passkeys';
	await run('cargo', ['build', '--locked', '-p', 'db3-demo', '--bin', 'db3-demo', '--no-default-features', '--features', features, '--target-dir', target], cwd, env);
	const executable = process.platform === 'win32' ? 'db3-demo.exe' : 'db3-demo';
	const binary = join(scratch, executable);
	await copyFile(join(target, 'debug', executable), binary);
	return binary;
}

/** Verifies the generated Rust consumer uses the exact extracted framework crate. */
async function packagedRustNotes(rust, scratch, env) {
	const typescript = fileURLToPath(new URL('../', import.meta.url));
	const go = resolve(env.DB3_GO_CHECKOUT ?? fileURLToPath(new URL('../../go/', import.meta.url)));
	const release = join(scratch, 'native-release');
	await run(process.execPath, ['contracts/stage-native-editions.mjs', go, rust, release], typescript, env);
	const manifest = JSON.parse(await readFile(join(release, 'release.json'), 'utf8'));
	const cwd = await createNativeProject(join(scratch, 'packaged-rust-notes'), 'rust', release);
	const crate = join(cwd, 'framework-preview/crates', `db3-app-${manifest.version}`);
	const selected = await run('cargo', ['pkgid', '-p', 'db3-app'], cwd, env);
	assert.ok(selected.startsWith(`path+${pathToFileURL(crate).href}#`), 'Rust must build from the extracted framework crate.');
	const archive = `crates/db3-app-${manifest.version}.crate`;
	const sha256 = createHash('sha256').update(await readFile(join(release, 'rust', archive))).digest('hex');
	assert.equal(sha256, manifest.editions.rust.artifacts[archive]);
	console.log('NOTES_PASSKEY_RUST_PACKAGE ' + JSON.stringify({ version: manifest.version, sha256 }));
	return { cwd, command: await buildRustNotes(cwd, scratch, env) };
}

/** Extracts a fixture bearer from the ordinary Notes session cookie. */
function bearer(edition, cookie) {
	const prefix = edition === 'Rust' ? 'db3_demo_session=' : 'db3_session=';
	assert.ok(cookie?.startsWith(prefix), `Expected the ordinary ${edition} Notes session cookie.`);
	return cookie.slice(prefix.length);
}

/** Sends competing copies of the same verified assertion and returns the sole issued session. */
async function raceSession(edition, origin, proof) {
	const answers = await Promise.all(Array.from({ length: 2 }, () => fetch(origin + signInPath, {
		method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
		body: JSON.stringify(proof), signal: AbortSignal.timeout(12_000),
	})));
	assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 401]);
	for (const answer of answers) {
		if (answer.status === 401) assert.equal(answer.headers.get('set-cookie'), null);
		await answer.json();
	}
	const cookie = answers.find(answer => answer.status === 200).headers.get('set-cookie')?.split(';')[0];
	bearer(edition, cookie);
	return cookie;
}

/** Exercises owned credential management and login on the ordinary Notes HTTP surface. */
async function verifyNotes(edition, origin, replace, database, schema) {
	const { data: config } = await request(origin, '/api/config', 200);
	assert.equal(config.passkeyEnabled, true);
	await request(origin, settingsPath, 401);
	const ownerCredentials = { name: 'Notes owner', email: 'passkey-owner@example.test', password };
	const survivorCredentials = { name: 'Surviving account', email: 'passkey-survivor@example.test', password };
	const { cookie: owner } = await request(origin, '/api/register', 201, { method: 'POST', body: ownerCredentials });
	const { cookie: staleSurvivor } = await request(origin, '/api/register', 201, { method: 'POST', body: survivorCredentials });
	const { data: { user: original } } = await request(origin, '/api/me', 200, { cookie: owner });
	const { data: { user: surviving } } = await request(origin, '/api/me', 200, { cookie: staleSurvivor });
	await request(origin, settingsPath + '/options', 403, {
		method: 'POST', cookie: owner, requestOrigin: 'https://another.example.test',
	});
	const { data: registration } = await request(origin, settingsPath + '/options', 200, { method: 'POST', cookie: owner });
	assert.deepEqual(registration.options.rp, { id: 'localhost', name: 'db3 Notes' });
	assert.equal(registration.options.authenticatorSelection.residentKey, 'required');
	assert.equal(registration.options.authenticatorSelection.userVerification, 'required');
	assert.equal(registration.options.attestation, 'none');
	const authenticator = new TestPasskey(origin);
	const enrollment = { state: registration.state, response: authenticator.create(registration.options) };
	const sessions = edition === 'Go' ? 'db3_go_sessions' : 'auth_tokens';
	const hash = createHash('sha256').update(bearer(edition, staleSurvivor)).digest();
	await database.query('UPDATE ??.?? SET ??=UTC_TIMESTAMP(3)-INTERVAL 1 HOUR WHERE ??=?', [
		schema, sessions, edition === 'Go' ? 'issued_at' : 'created_at',
		edition === 'Go' ? 'token_digest' : 'token_hash', edition === 'Go' ? hash : hash.toString('hex'),
	]);
	await request(origin, settingsPath + '/options', 401, { method: 'POST', cookie: staleSurvivor });
	await request(origin, settingsPath, 401, { method: 'POST', cookie: staleSurvivor, body: enrollment });
	const { cookie: survivor } = await request(origin, '/api/login', 200, { method: 'POST', body: {
		email: survivorCredentials.email, password,
	} });
	await request(origin, settingsPath, 400, { method: 'POST', cookie: survivor, body: enrollment });
	await request(origin, settingsPath, 400, { method: 'POST', cookie: owner, body: {
		state: registration.state, response: new TestPasskey('https://another.example.test').create(registration.options),
	} });
	const { data: { passkey: saved } } = await request(origin, settingsPath, 200, { method: 'POST', cookie: owner, body: enrollment });
	assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'id', 'lastUsedAt', 'name', 'synced']);
	assert.equal(saved.name, 'iCloud Keychain');
	assert.equal(saved.synced, true);
	assert.equal(saved.lastUsedAt, null);
	await request(origin, settingsPath, 400, { method: 'POST', cookie: owner, body: enrollment });
	const credentialPath = settingsPath + '/' + saved.id;
	await request(origin, credentialPath + '/rename', 404, { method: 'POST', cookie: survivor, body: { name: 'Someone else' } });
	await request(origin, credentialPath + '/remove', 404, { method: 'POST', cookie: survivor });
	await request(origin, credentialPath + '/rename', 200, { method: 'POST', cookie: owner, body: { name: '  Notes laptop  ' } });
	const ownerPasskeys = (await request(origin, settingsPath, 200, { cookie: owner })).data.passkeys;
	assert.equal(ownerPasskeys[0].name, 'Notes laptop');
	assert.deepEqual((await request(origin, settingsPath, 200, { cookie: survivor })).data.passkeys, []);
	const excluded = (await request(origin, settingsPath + '/options', 200, { method: 'POST', cookie: owner })).data.options.excludeCredentials;
	assert.deepEqual(excluded.map(credential => credential.id), [authenticator.credentialId]);

	await enrollAuthenticator(origin, owner);
	const { data: passwordPrompt, cookie: passwordSession } = await request(origin, '/api/login', 200, {
		method: 'POST', body: { email: ownerCredentials.email, password },
	});
	assert.ok(passwordPrompt.twoFactor);
	assert.equal(passwordSession, undefined);
	const { data: challenge } = await request(origin, signInPath + '/options', 200, { method: 'POST' });
	assert.equal(challenge.options.rpId, 'localhost');
	assert.equal(challenge.options.userVerification, 'required');
	assert.equal(challenge.options.allowCredentials?.length ?? 0, 0);
	const proof = { state: challenge.state, response: authenticator.get(challenge.options) };
	await replace();

	// Refuse one session insert in the disposable schema to check that the same prompt can retry.
	await database.query(`CREATE TRIGGER ??.fixture_reject_session BEFORE INSERT ON ??.??
		FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused a session insert'`, [schema, schema, sessions]);
	try {
		const refused = await request(origin, signInPath, 500, { method: 'POST', body: proof });
		assert.equal(refused.cookie, undefined);
	} finally {
		await database.query('DROP TRIGGER ??.fixture_reject_session', [schema]);
	}
	const signedIn = await raceSession(edition, origin, proof);
	assert.equal((await request(origin, '/api/me', 200, { cookie: signedIn })).data.user.id, original.id);
	assert.ok((await request(origin, settingsPath, 200, { cookie: signedIn })).data.passkeys[0].lastUsedAt);
	await request(origin, signInPath, 401, { method: 'POST', body: proof });

	await request(origin, '/api/account/merge', 200, {
		method: 'POST', body: { confirm: true }, authorization: 'Bearer ' + bearer(edition, signedIn), cookie: survivor,
	});
	assert.equal((await request(origin, '/api/me', 200, { cookie: signedIn })).data.user, null);
	const { data: afterMerge } = await request(origin, signInPath + '/options', 200, { method: 'POST' });
	const { cookie: merged } = await request(origin, signInPath, 200, {
		method: 'POST', body: { state: afterMerge.state, response: authenticator.get(afterMerge.options) },
	});
	assert.equal((await request(origin, '/api/me', 200, { cookie: merged })).data.user.id, surviving.id);
	await request(origin, credentialPath + '/remove', 200, { method: 'POST', cookie: survivor });
	assert.deepEqual((await request(origin, settingsPath, 200, { cookie: survivor })).data.passkeys, []);
	const { data: removed } = await request(origin, signInPath + '/options', 200, { method: 'POST' });
	await request(origin, signInPath, 401, { method: 'POST', body: { state: removed.state, response: authenticator.get(removed.options) } });
	const { data: recreate } = await request(origin, settingsPath + '/options', 200, { method: 'POST', cookie: survivor });
	await request(origin, settingsPath, 400, {
		method: 'POST', cookie: survivor, body: { state: recreate.state, response: authenticator.create(recreate.options) },
	});
}

/** Creates one disposable schema, starts Notes through its usual entry point and cleans up both. */
async function withNotesHost(edition) {
	const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
	assert.equal(endpoint.protocol, 'mysql:');
	assert.equal(endpoint.hostname, '127.0.0.1');
	const root = await mkdtemp(join(tmpdir(), 'db3-notes-passkeys-'));
	const schema = 'db3_passkey_notes_' + randomBytes(6).toString('hex');
	let database;
	let stop;
	let stopVite;
	try {
		database = await createConnection(endpoint.href);
		await database.query('CREATE DATABASE ??', [schema]);
		endpoint.pathname = '/' + schema;
		const port = await availablePort();
		const useVite = flags.includes('--browser') && edition === 'TypeScript';
		const apiPort = useVite ? await availablePort() : port;
		const origin = 'http://localhost:' + port;
		const env = {
			...process.env, NODE_ENV: 'test', DB_CONNECTION: 'mariadb', DATABASE_URL: endpoint.href,
			HOST: '127.0.0.1', PORT: String(apiPort), APP_ORIGIN: origin,
			APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
			DB3_NOTES_PASSKEYS: '1', DB3_NOTES_FILES: join(root, 'files'),
			DB3_DATABASE_DSN: `${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}@tcp(${endpoint.host})/${schema}?parseTime=true`,
			DB3_DEMO_DATA_ROOT: root, DB3_DEMO_DATABASE_URL: endpoint.href, DB3_DEMO_PORT: String(apiPort),
			DB3_NOTES_HTTP_ERROR_BOUNDARY: '1', DB3_NOTES_CACHE_STORE: 'memory', DB3_QUEUES: '', QUEUE_WORKER: 'false',
			DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WEB_PUSH: '', DB3_NOTES_MCP_WORKSPACE: '', DB3_NOTES_WORKSPACE_SUMMARY: '',
			OPENAI_API_KEY: '', DB3_AI_API_KEY: '', STRIPE_SECRET_KEY: '',
			DB3_DEMO_AI_MODE: 'simulated', DB3_NOTES_STRIPE_WEBHOOK_SECRET: '', DB3_NOTES_STRIPE_API_KEY: '', DB3_NOTES_STRIPE_API_ORIGIN: '',
			DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
			DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		};
		const project = await notesProject(edition, root, env);
		prepare(`${edition} Notes passkey migration`, project.command, project.migration, project.cwd, env);
		const host = { ...project, name: `${edition} Notes passkeys`, args: project.web, env };
		stop = await start(host);
		if (useVite) {
			const require = createRequire(join(project.cwd, 'package.json'));
			const vite = join(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
			stopVite = await start({
				name: 'Codex Notes passkey Vite', command: process.execPath, cwd: project.cwd, ready: 'Local:',
				args: [vite, '--configLoader', 'runner', '--port', String(port), '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(apiPort) },
			});
		}
		/** Keeps the saved challenge while replacing the Notes process and its connection pool. */
		async function replace() {
			assert.deepEqual(await stop(), { code: 0, signal: null });
			stop = undefined;
			stop = await start(host);
		}
		await verifyNotes(edition, origin, replace, database, schema);
		if (flags.includes('--browser')) {
			const { verifyNotesPasskeyBrowser } = await import('./verify-notes-passkey-browser.mjs');
			await verifyNotesPasskeyBrowser(origin, root, edition);
		}
	} finally {
		try {
			try {
				if (stopVite) {
					const { code, signal } = await stopVite();
					assert.ok(code === 0 || code === 143 || signal === 'SIGTERM', 'The owned Vite process must shut down.');
				}
			} finally {
				if (stop) assert.deepEqual(await stop(), { code: 0, signal: null });
			}
		} finally {
			try {
				await database?.query('DROP DATABASE IF EXISTS ??', [schema]);
			} finally {
				try { await database?.end(); } finally { await rm(root, { recursive: true, force: true }); }
			}
		}
	}
}

for (const edition of editions) await verifyCompatibilityCase(caseId, edition, () => withNotesHost(edition));
