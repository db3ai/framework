import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { startLoopbackMail } from './loopback-mail.mjs';
import { availablePort, enrollAuthenticator, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { openRecovery, redeemCode, requestCode, signInAgain } from './notes-recovery-browser.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && new Set(options).size === options.length
	&& options.every(option => option === '--browser' || option === '--key-file'),
	'Usage: node --import tsx contracts/test-notes-recovery-mail.mjs GO_CHECKOUT RUST_CHECKOUT [--browser] [--key-file]');
assert.ok(process.env.DB3_TEST_DATABASE_URL, 'Set DB3_TEST_DATABASE_URL to a disposable MariaDB login.');
const base = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(base.protocol) && ['127.0.0.1', 'localhost'].includes(base.hostname));
const port = Number(base.port || 3306);
const username = decodeURIComponent(base.username);
const password = decodeURIComponent(base.password);
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: ts, prefix: cli } = typescriptNotesProject();
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-recovery-mail-'));
const admin = await createConnection({ host: base.hostname, port, user: username, password, connectTimeout: 5000 })
	.catch(async error => { await rm(root, { recursive: true, force: true }); throw error; });
const runFile = promisify(execFile);
const ownerEmail = 'owner@example.test';
const secondEmail = 'reader@example.test';
const original = 'Fixture original password 4!';
const replacement = 'Fixture replacement password 7!';

/** Runs the real producer and worker commands with a private simulated provider and database. */
async function exercise(edition, providerName, page) {
	const origin = 'http://127.0.0.1:' + await availablePort();
	const vitePort = page && edition.name === 'TypeScript' ? await availablePort() : undefined;
	const schema = 'db3_notes_recovery_' + randomBytes(8).toString('hex');
	const directory = resolve(root, edition.name, providerName);
	const fromKeyFile = options.includes('--key-file') && providerName === 'resend';
	const project = resolve(directory, 'key-project');
	const runtimeDirectory = fromKeyFile && edition.name !== 'TypeScript' ? project : edition.cwd;
	const database = new URL(base);
	database.pathname = '/' + schema;
	const received = [];
	const provider = await startLoopbackMail(providerName, message => {
		assert.equal(message.from, 'Notes <notes@example.test>');
		assert.equal(message.subject, 'Notes password recovery');
		assert.ok(message.to.length === 1 && [ownerEmail, secondEmail].includes(message.to[0]));
		const proof = /^Open (\S+) and enter this one-time Notes password reset code:\n([A-Za-z0-9_-]{43})\n$/.exec(message.text ?? '');
		assert.ok(proof, 'The provider receives a browser link and one synthetic recovery code.');
		const [, link, token] = proof;
		assert.equal(link, origin + '/auth/recovery.html#reset');
		received.push({ token, link, digest: createHash('sha256').update(JSON.stringify(message)).digest('hex'), recipient: message.to[0] });
	});
	const env = {
		...process.env, ...provider.env,
		NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: new URL(origin).port,
		APP_URL: 'https://legacy-notes.example.test/old', PUBLIC_APP_URL: 'https://other-notes.example.test',
		DB_CONNECTION: 'mariadb', DB_POOL_MIN: '1', DB_POOL_MAX: '4',
		DB3_DEMO_DATABASE_URL: '', DB3_DATABASE_DSN: '',
		DATABASE_URL: providerName === 'resend' ? database.toString() : '',
		DB_HOST: base.hostname.replace(/^\[|\]$/g, ''), DB_PORT: providerName === 'resend' ? 'unused' : String(port),
		DB_DATABASE: schema, DB_USER: username, DB_PASSWORD: password,
		DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: new URL(origin).port, DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_NOTES_RECOVERY_PROVIDER: providerName, DB3_NOTES_RECOVERY_OUTBOX: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '', APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_CACHE_NAMESPACE: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_MACHINE_GRANT_FILE: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	let stop;
	let stopVite;
	let databaseCreated = false;

	/** Processes one available job while the same-process provider simulator can answer it. */
	async function work() {
		await runFile(edition.command, edition.worker, { cwd: runtimeDirectory, env, timeout: 30000, killSignal: 'SIGKILL' });
	}

	/** Reads only delivery state and sealed proof data from the disposable database. */
	async function ledger() {
		return (await admin.query('SELECT sealed,settled FROM ' + schema + '.notes_recovery_deliveries'))[0];
	}

	/** Counts issuance without inspecting or printing credentials. */
	async function proofCount() {
		const [[row]] = await admin.query('SELECT COUNT(*) AS count FROM ' + schema + '.' + edition.proofs);
		return Number(row.count);
	}

	try {
		let savedKey;
		if (fromKeyFile) {
			const keyFile = resolve(project, '.env');
			const typeScript = edition.name === 'TypeScript';
			await mkdir(project, { recursive: true });
			await symlink(resolve(edition.cwd, typeScript ? 'server' : 'db3'), resolve(project, typeScript ? 'server' : 'db3'), 'dir');
			delete env.APP_KEY;
			env.DOTENV_CONFIG_PATH = keyFile;
			const args = typeScript ? [resolve(ts, cli[0]), 'security:ensure-key'] : ['security:ensure-key'];
			const ready = await runFile(edition.command, args, { cwd: project, env, timeout: 30000, killSignal: 'SIGKILL' });
			assert.match(ready.stdout, /Application key is configured\./);
			assert.doesNotMatch(ready.stdout, /base64:[A-Za-z0-9+/]{43}=/);
			savedKey = await readFile(keyFile);
		}
		await admin.query('CREATE DATABASE ' + schema);
		databaseCreated = true;
		prepare(edition.name + ' recovery migration', edition.migration.command ?? edition.command, edition.migration.args, runtimeDirectory, env);
		const host = { ...edition, cwd: runtimeDirectory, env: vitePort ? { ...env, PORT: String(vitePort) } : env };
		stop = await start(host);
		if (vitePort) {
			stopVite = await start({ name: 'Notes Vite', command: process.execPath, cwd: edition.cwd, ready: 'Local:',
				args: ['../../node_modules/vite/bin/vite.js', '--configLoader', 'runner', '--port', env.PORT, '--strictPort'],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: String(vitePort) } });
		}
		const owner = await register(origin, 'Owner', ownerEmail);
		const second = await register(origin, 'Reader', secondEmail);
		let factor;
		const title = 'A note saved before recovery';
		if (page) {
			await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: { title, body: 'The same account will read this after recovery.' } });
			factor = await enrollAuthenticator(origin, owner);
			await openRecovery(page, origin);
		}

		await request(origin, '/api/password/forgot', 400, {
			method: 'POST', body: { email: ownerEmail, provider: providerName },
		});
		assert.deepEqual(await ledger(), []);
		const unknown = page ? await requestCode(page, origin, 'anonymous@example.test') : await forgot(origin, 'anonymous@example.test');
		await work();
		assert.equal(received.length, 0);
		assert.equal(await proofCount(), 0);
		assert.deepEqual((await ledger()).map(row => [row.sealed, Number(row.settled)]), [[null, 1]]);

		const ordinaryRequest = page ? requestCode(page, origin, ownerEmail) : forgot(origin, ownerEmail);
		for (const reply of await Promise.all([forgot(origin, '  OWNER@example.test  '), ordinaryRequest])) {
			assert.deepEqual(reply, unknown);
		}
		assert.equal((await ledger()).length, 2);
		provider.next('lose-acknowledgement');
		assert.equal((await stop()).code, 0);
		stop = undefined;
		await work();
		assert.equal(received.length, 1);
		assert.equal(received[0].recipient, ownerEmail);
		assert.equal(await proofCount(), 1);
		const pending = (await ledger()).find(row => !Number(row.settled));
		assert.ok(pending?.sealed?.startsWith('security:1:aes-256-gcm:'), 'Issued proof and sealed job commit together.');
		assert.ok(!pending.sealed.includes(received[0].token), 'Pending storage excludes the plaintext proof.');
		if (edition.name === 'Rust' && providerName === 'resend') {
			// Exercise the ordinary release migration while a delivered proof is awaiting acknowledgement.
			await admin.query("SET time_zone = '+00:00'");
			const relation = schema + '.password_reset_tokens';
			const rows = 'SELECT CAST(expires_at AS CHAR) AS deadline FROM ' + relation;
			await admin.query('ALTER TABLE ' + relation + ' MODIFY COLUMN expires_at TIMESTAMP(3) NOT NULL');
			const [legacy] = await admin.query(rows);
			prepare('Rust Notes recovery expiry upgrade', edition.command, edition.migration.args, runtimeDirectory, env);
			const [[column]] = await admin.query(`SELECT COLUMN_TYPE AS kind FROM information_schema.COLUMNS
				WHERE TABLE_SCHEMA=? AND TABLE_NAME='password_reset_tokens' AND COLUMN_NAME='expires_at'`, [schema]);
			assert.equal(column.kind, 'datetime(3)');
			assert.deepEqual((await admin.query(rows))[0], legacy);
			console.log('Rust Notes preserved the pending proof deadline through the release migration.');
		}
		await wait(1200); // The ordinary worker persists a one-second retry deadline.
		await work();
		assert.equal(received.length, 2);
		assert.equal(received[0].digest, received[1].digest);
		const expectedAcceptances = providerName === 'resend' ? 1 : 2;
		if (providerName === 'resend') {
			assert.equal(provider.requests[0].retryKey, provider.requests[1].retryKey);
			assert.match(provider.requests[0].retryKey, /^notes\/recovery\//);
		}
		assert.equal(provider.accepted.size, expectedAcceptances);
		assert.equal(await proofCount(), 1);
		assert.ok((await ledger()).every(row => row.sealed === null && Number(row.settled)));

		stop = await start(host);
		if (page) await redeemCode(page, origin, received[0], replacement);
		else await redeem(origin, ownerEmail, received[0].token, 200);
		await redeem(origin, ownerEmail, received[0].token, 400);
		assert.equal((await request(origin, '/api/me', 200, { cookie: owner })).data.user, null);
		assert.equal((await request(origin, '/api/me', 200, { cookie: second })).data.user.email, secondEmail);
		if (page) await signInAgain(page, origin, {
			email: ownerEmail, password: replacement, factor, title, cookieName: owner.split('=', 1)[0],
		});
		else await request(origin, '/api/login', 200, { method: 'POST', body: { email: ownerEmail, password: replacement } });

		await forgot(origin, secondEmail);
		await admin.query('ALTER TABLE ' + schema + '.notes_recovery_deliveries ADD CONSTRAINT fixture_seal_unavailable CHECK (sealed IS NULL)');
		await work();
		assert.equal(received.length, 2);
		assert.equal(await proofCount(), 1, 'A failed seal must leave no newly issued proof.');
		await admin.query('ALTER TABLE ' + schema + '.notes_recovery_deliveries DROP CONSTRAINT fixture_seal_unavailable');
		provider.next('lose-acknowledgement');
		await wait(1200);
		await work();
		assert.equal(received.length, 3);
		assert.equal(received[2].recipient, secondEmail);
		assert.equal(await proofCount(), 2);
		await redeem(origin, secondEmail, received[2].token, 200);
		await wait(1200);
		await work();
		assert.equal(received.length, 3, 'A redeemed proof stops a later delivery attempt.');
		assert.equal(provider.accepted.size, expectedAcceptances + 1);
		assert.ok((await ledger()).every(row => row.sealed === null && Number(row.settled)));
		provider.verify();
		if (savedKey) {
			const identity = await request(origin, '/api/login', 200, { method: 'POST', body: { email: secondEmail, password: replacement } });
			await enrollAuthenticator(origin, identity.cookie);
			assert.ok((await readFile(resolve(project, '.env'))).equals(savedKey), 'The configured key changed after a process restart.');
			console.log(edition.name + ' loaded the same file-backed key in replacement recovery workers and the restarted web role.');
		}
		assert.equal((await stop()).code, 0);
		stop = undefined;
		console.log(edition.name + ' ' + providerName + ' recovery preserved one proof across worker restarts, failed preparation and redemption');
		if (page) console.log(edition.name + ' browser recovered the password and signed back in with the existing second factor');
	} finally {
		try { await stop?.(); } finally {
			try { await stopVite?.(); } finally {
				try { await provider.close(); } finally { if (databaseCreated) await admin.query('DROP DATABASE ' + schema); }
			}
		}
	}
}


/** Registers one synthetic account and obtains its original session cookie. */
async function register(origin, name, email) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: { name, email, password: original } });
	assert.ok(cookie);
	return cookie;
}

/** Requests recovery and checks that the public acknowledgement contains neither a token nor a session. */
async function forgot(origin, email) {
	const { data, cookie } = await request(origin, '/api/password/forgot', 202, { method: 'POST', body: { email } });
	assert.deepEqual(data, { ok: true });
	assert.equal(cookie, undefined);
	return data;
}

/** Uses the ordinary password reset action without passing the proof through any URL. */
async function redeem(origin, email, token, status) {
	const reply = await request(origin, '/api/password/reset', status, { method: 'POST', body: { email, token, password: replacement } });
	assert.equal(reply.cookie, undefined);
	if (status === 200) assert.deepEqual(reply.data, { ok: true });
}

let browser;
try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root, { rustDefaults: true });
	let page;
	if (options.includes('--browser')) {
		const { chromium } = await import('playwright');
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-recovery-browser'), {
			headless: true, viewport: { width: 400, height: 850 },
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(15_000);
	}
	const editions = [
		{ name: 'TypeScript', command: process.execPath, args: ['--import', 'tsx', 'server/index.ts'], cwd: ts,
			ready: 'DB3 API ready.', migration: { command: 'npm', args: ['run', 'db:migrate'] },
			worker: ['--import', 'tsx', 'server/queue.ts', 'queue:work', '--once', '--queue', 'notes-recovery'], proofs: 'password_reset_tokens' },
		{ name: 'Go', command: goBinary, args: ['-role=web'], cwd: go, ready: 'db3 Go Notes ready at',
			migration: { args: ['-migrate'] }, worker: ['-recovery-once'], proofs: 'db3_go_password_reset_tokens' },
		{ name: 'Rust', command: rustBinary, args: ['--web'], cwd: rust, ready: 'db3 Rust demo ready at',
			migration: { args: ['--migrate'] }, worker: ['--recovery-once'], proofs: 'password_reset_tokens' },
	];
	for (const edition of editions) {
		await verifyCompatibilityCase('auth.password-recovery-mail.v1', edition.name, async () => {
			for (const provider of ['resend', 'mailgun']) await exercise(edition, provider, provider === 'resend' ? page : undefined);
		});
	}
} finally {
	try { await browser?.close(); } finally {
		try { await admin.end(); } finally { await rm(root, { recursive: true, force: true }); }
	}
}
