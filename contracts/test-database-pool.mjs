import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withModelFieldDatabase } from './model-field-database.mjs';
import { availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const flags = new Set(options);
assert.ok(goCheckout && rustCheckout && flags.size === options.length && options.every(flag => ['--notes', '--packaged', '--non-utc'].includes(flag)),
	'Supply both checkouts or generated projects with --packaged. Use --notes for the Notes workflow and --non-utc to require a non-UTC server.');
const packaged = flags.has('--packaged');
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const fixturePath = 'fixtures/database-connection-v1.json';
/** Selects the installed fixture for native package checks. */
const fixturesFor = checkout => packaged ? resolve(checkout, 'framework-preview/contracts') : contracts;
if (packaged) {
	const expected = await readFile(resolve(contracts, fixturePath));
	for (const checkout of [go, rust]) assert.deepEqual(await readFile(resolve(fixturesFor(checkout), fixturePath)), expected);
}
const probes = {
	TypeScript: { command: process.execPath, args: ['--import', 'tsx', '--test', 'contracts/tests/database-connection.test.ts'], cwd: typescript },
	Go: { command: packaged ? 'sh' : 'go', args: [...(packaged ? ['scripts/go.sh'] : []), 'test', '-count=1', '-v',
		'-run', '^(TestSharedConnectionSettings|TestNativeDSNOverride|TestConfiguredDatabasePool)$',
		packaged ? 'github.com/db3ai/framework-go/db' : './db'], cwd: go },
	Rust: { command: 'cargo', args: ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--test', 'db_connection', '--', '--include-ignored'], cwd: rust },
};

/** Runs settings and session probes against an account confined to the disposable schema. */
async function verifyPool(edition, { admin, databaseURL }) {
	const [[{ timezone }]] = await admin.query('SELECT @@global.time_zone AS timezone');
	if (flags.has('--non-utc')) assert.match(timezone, /^[+-](?!00:00)\d{2}:\d{2}$/, 'Use a server with a non-UTC default timezone.');
	const endpoint = new URL(databaseURL);
	endpoint.searchParams.set(edition === 'Go' ? 'time_zone' : 'timezone', edition === 'Go' ? "'+03:30'" : '+03:30');
	const { command, args, cwd } = probes[edition];
	prepare(edition + ' database connection fixture', command, args, cwd, {
		...process.env, TZ: 'Pacific/Auckland', GOWORK: 'off', DB3_CONTRACTS_DIR: edition === 'TypeScript' ? contracts : fixturesFor(cwd),
		DB3_TEST_CONNECTION_URL: endpoint.href, DB3_TEST_CONNECTION_SERVER_ZONE: timezone,
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
	});
	console.log(`${edition} kept all concurrent sessions in UTC with server default ${timezone}.`);
}

/** Runs a normal Notes operator command and returns the worker's output. */
function notesCommand(edition, args, env) {
	const result = spawnSync(edition.command, [...edition.prefix, ...args], { cwd: edition.cwd, env, encoding: 'utf8', timeout: 30_000 });
	assert.equal(result.status, 0, result.error?.message ?? (result.stdout + result.stderr));
	return result.stdout + result.stderr;
}

/** Uses field settings for migration and job delivery, with the same schema opened by URL in the web role. */
async function verifyNotes(edition, directory, databaseURL) {
	const fixture = JSON.parse(await readFile(resolve(contracts, 'fixtures/notes-realtime-v1.json'), 'utf8'));
	const workflow = JSON.parse(await readFile(resolve(contracts, 'fixtures/queue-connection-recovery-v1.json'), 'utf8'));
	const endpoint = new URL(databaseURL);
	const port = String(await availablePort());
	const origin = 'http://127.0.0.1:' + port;
	await mkdir(directory);
	const settings = {
		PATH: process.env.PATH, TMPDIR: directory, TZ: 'Pacific/Auckland', NODE_ENV: 'development',
		DOTENV_CONFIG_PATH: resolve(directory, 'notes.env'),
		HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin, DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_FILES: resolve(directory, 'files'), DB3_NOTES_DISK: 'local', DB3_STORAGE_DISKS: '', DB3_NOTES_CACHE_STORE: 'memory',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), OPENAI_API_KEY: '', DB3_AI_API_KEY: '', DB3_DEMO_AI_MODE: 'simulated',
		DB_CONNECTION: 'mariadb', DB_POOL_MIN: '1', DB_POOL_MAX: '4', DB3_DATABASE_DSN: '', DB3_DEMO_DATABASE_URL: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', DB3_NOTES_WORKSPACE_SUMMARY: '1', PLATFORM_LOG_DEVTOOLS: '0',
	};
	const fields = {
		...settings, DATABASE_URL: '', DB_HOST: endpoint.hostname, DB_PORT: endpoint.port,
		DB_DATABASE: decodeURIComponent(endpoint.pathname.slice(1)), DB_USER: decodeURIComponent(endpoint.username),
		DB_PASSWORD: decodeURIComponent(endpoint.password),
	};
	const url = { ...settings, DATABASE_URL: databaseURL, DB_PORT: 'conflicting-field' };
	prepare(edition.name + ' Notes migration with individual settings', edition.migration.command ?? edition.command,
		edition.migration.args, edition.cwd, fields);
	const stop = await start({ ...edition, env: url });
	try {
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: fixture.owner });
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: fixture.note });
		const queue = 'notes-connection-fixture';
		const submitted = notesCommand(edition, ['queue:dispatch', workflow.job, '{}', '--queue', queue], url);
		assert.match(submitted, /Dispatched .* as job [A-Za-z0-9-]+\./);
		const output = notesCommand(edition, ['queue:work', '--once', '--queue', queue], fields);
		assert.match(output, /Notes workspace summary: 1 saved notes/);
		const { data } = await request(origin, '/api/notes/' + note.id, 200, { cookie });
		assert.equal(data.note.body, fixture.note.body);
	} finally {
		assert.equal((await stop()).code, 0);
	}
	console.log(`${edition.name} Notes migrated with fields, saved a note through the URL-configured web role and counted it from a field-configured worker.`);
}

const root = flags.has('--notes') ? await mkdtemp(resolve(tmpdir(), 'db3-notes-connection-')) : undefined;
try {
	const roles = root ? notesWebRoles(go, rust, notesFixtureBinaries(go, rust, root)) : [];
	for (const name of Object.keys(probes)) {
		await verifyCompatibilityCase('data.database-pool.v1', name, () => withModelFieldDatabase('connection', async fixture => {
			await verifyPool(name, fixture);
			if (root) await verifyNotes(roles.find(role => role.name === name), resolve(root, name), fixture.databaseURL);
		}, { password: 'fixture %2F:@/?#&+ ' + randomBytes(12).toString('hex') }));
	}
} finally {
	if (root) await rm(root, { recursive: true, force: true });
}
