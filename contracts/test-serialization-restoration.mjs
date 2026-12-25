import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { bounded, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const { positionals, values: options } = parseArgs({
	allowPositionals: true,
	options: { packaged: { type: 'boolean' }, 'rust-test': { type: 'string' } },
});
const [go, rust] = positionals;
const packaged = options.packaged;
const rustTest = options['rust-test'];
assert.ok(positionals.length === 2, 'Pass source checkouts or generated projects with --packaged.');
const root = fileURLToPath(new URL('..', import.meta.url));
const fixtureSource = await readFile(resolve(root, 'contracts/fixtures/serialization-lookups-v1.json'));
const fixture = JSON.parse(fixtureSource);
assert.equal(fixture.version, 1);
if (packaged) {
	for (const project of [go, rust]) {
		assert.deepEqual(await readFile(resolve(project, 'framework-preview/contracts/fixtures/serialization-lookups-v1.json')), fixtureSource);
	}
}
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable loopback MariaDB.');
const table = 'serializer_lookup_rows';
const source = 'serializer_lookup_source';
const admitted = 'DB3 restored record queries ready';

/** Builds the portable reference used in a constructor payload. */
function reference(id, model = fixture.model) {
	return { $platform: 'active-record', model, id };
}

/** Creates a saved envelope with the same registered root in each runtime. */
function wire(state) {
	return { format: 'platform.serialized-object', version: 1, name: fixture.class, state };
}

const ids = Array.from({ length: fixture.recordCount }, (_, index) => index + 1);
ids[ids.length - 1] = fixture.lastId;
let boundary = reference(fixture.lastId);
for (let level = 1; level < fixture.lastReferenceDepth; level++) boundary = [boundary];
const cases = {
	fixture,
	valid: wire({ rows: ids.map(id => reference(id)), repeated: fixture.repeated.map(position => reference(ids[position - 1])), alias: reference(fixture.stringKey), boundary }),
	invalid: wire([...ids.slice(0, fixture.concurrency + 1).map(id => reference(id)), reference(1, 'unregistered')]),
	missing: wire([reference(fixture.missingId), reference(fixture.missingId)]),
	unavailable: wire([reference(1, fixture.unavailableModel)]),
};

/** Creates the real ORM data and a view that blocks reads and counts completed lookups. */
async function prepare(control, lockName) {
	await control.query(`CREATE TABLE ${source} (id BIGINT PRIMARY KEY, title VARCHAR(100) NOT NULL)`);
	await control.query('CREATE SEQUENCE serializer_lookup_reads START WITH 1 NOCACHE');
	await control.query(`INSERT INTO ${source} (id, title) VALUES ?`, [ids.map(id => [id, fixture.beforeTitle])]);
	await control.execute(`UPDATE ${source} SET title=?`, [fixture.currentTitle]);
	const lock = control.escape(lockName);
	await control.query(`CREATE ALGORITHM=MERGE VIEW ${table} AS
		SELECT id, IF(GET_LOCK(${lock}, 30)=1 AND RELEASE_LOCK(${lock})=1,
			CONCAT(title, '#', NEXT VALUE FOR serializer_lookup_reads), NULL) AS title
		FROM ${source}`);
	const [[result]] = await control.execute('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
	assert.equal(result.acquired, 1);
}

/** Observes the number of genuine model queries currently held by MariaDB. */
async function activeReads(admin, schema) {
	const [[result]] = await admin.execute(`SELECT COUNT(*) AS active FROM information_schema.PROCESSLIST
		WHERE DB=? AND INFO LIKE ?`, [schema, `%${table}%`]);
	return Number(result.active);
}

/** Verifies that the ninth operation waits while all eight lookup slots are occupied. */
async function waitForLookupBound(admin, schema, edition) {
	const deadline = performance.now() + 6_000;
	let active = 0;
	while (performance.now() < deadline) {
		active = await activeReads(admin, schema);
		assert.ok(active <= fixture.concurrency, edition + ' exceeded its model lookup budget');
		if (active === fixture.concurrency) {
			await delay(80);
			assert.equal(await activeReads(admin, schema), fixture.concurrency, edition + ' must hold the remaining lookup requests');
			return;
		}
		await delay(15);
	}
	assert.fail(edition + ' admitted ' + active + ' simultaneous model reads instead of ' + fixture.concurrency);
}

/** Drives one installed or source serializer and cleans up the owned test process on failure. */
async function runEdition(edition, admin, schema, control, lockName, caseFile, endpoint) {
	const port = endpoint.port || '3306';
	const env = { ...process.env, GOWORK: 'off', DB3_SERIALIZER_CASES: caseFile,
		DB3_SERIALIZER_DATABASE_URL: endpoint.href.replace(/^mariadb:/, 'mysql:'),
		DB3_SERIALIZER_DATABASE_DSN: `${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}@tcp(127.0.0.1:${port})/${schema}?parseTime=true`,
	};
	const child = spawn(edition.command, edition.args, { cwd: edition.cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
	const exit = new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => resolve({ code, signal }));
	});
	const started = Promise.withResolvers();
	let output = '';
	/** Records the fixture marker regardless of chunk boundaries or output stream. */
	function capture(chunk) {
		output = (output + chunk).slice(-12_000);
		if (output.includes(admitted)) started.resolve();
	}
	child.stdout.on('data', capture);
	child.stderr.on('data', capture);
	/** Stops only the process group created by this test invocation. */
	function stop(signal) {
		if (!child.pid) return;
		try {
			if (process.platform === 'win32') child.kill(signal);
			else process.kill(-child.pid, signal);
		} catch (error) {
			if (error.code !== 'ESRCH') throw error;
		}
	}
	try {
		await bounded(Promise.race([started.promise, exit.then(status => {
			throw new Error(edition.name + ' exited before lookup admission (' + (status.code ?? status.signal) + ')');
		})]), 180_000, edition.name + ' serializer startup');
		await waitForLookupBound(admin, schema, edition.name);
		const [[result]] = await control.execute('SELECT RELEASE_LOCK(?) AS released', [lockName]);
		assert.equal(result.released, 1);
		const status = await bounded(exit, 15_000, edition.name + ' serializer completion');
		assert.equal(status.code, 0, edition.name + ' serializer returned ' + (status.code ?? status.signal));
		const [[counter]] = await control.query('SELECT next_not_cached_value AS next FROM serializer_lookup_reads');
		assert.equal(Number(counter.next) - 1, fixture.recordCount + 1, 'one read per typed identity');
		console.log(edition.name + ' serializer verified eight concurrent reads, shared identities, a record at depth 63, the largest safe numeric key and failure paths.');
	} catch (error) {
		throw new Error(error.message + '\n' + output, { cause: error });
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			stop('SIGTERM');
			await bounded(exit, 8_000, edition.name + ' serializer cleanup').catch(async () => {
				stop('SIGKILL');
				await exit;
			});
		}
	}
}

const directory = await mkdtemp(resolve(tmpdir(), 'db3-restore-cases-'));
const caseFile = resolve(directory, 'cases.json');
let admin;
try {
	await writeFile(caseFile, JSON.stringify(cases), { mode: 0o600 });
	admin = await createConnection(database.href);
	const editions = [
		{ name: 'TypeScript', cwd: root, command: process.execPath, args: ['--import', 'tsx', 'contracts/tests/serialization-bounded.ts'] },
		{ name: 'Go', cwd: resolve(go), command: packaged ? 'sh' : 'go',
			args: [...(packaged ? ['scripts/go.sh'] : []), 'test', '-mod=readonly', '-count=1', '-v', '-run', '^TestBoundedRecordRestoration$',
				packaged ? 'github.com/db3ai/framework-go/serialization' : './serialization'] },
		{ name: 'Rust', cwd: resolve(rust), command: rustTest ?? 'cargo', args: rustTest
			? ['bounded_record_restoration', '--nocapture']
			: ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app',
				'--no-default-features', '--test', 'serializer_bounded', '--', '--nocapture'] },
	];
	for (const edition of editions) {
		await verifyCompatibilityCase('data.serializer-restoration.v1', edition.name, async () => {
			const schema = 'db3_restore_' + randomBytes(8).toString('hex');
			const endpoint = new URL(database);
			endpoint.pathname = '/' + schema;
			const lockName = schema + '_barrier';
			await admin.query('CREATE DATABASE ??', [schema]);
			let control;
			try {
				control = await createConnection(endpoint.href);
				await prepare(control, lockName);
				await runEdition(edition, admin, schema, control, lockName, caseFile, endpoint);
			} finally {
				try { await control?.end(); }
				finally { await admin.query('DROP DATABASE ??', [schema]); }
			}
		});
	}
} finally {
	try { await admin?.end(); }
	finally { await rm(directory, { recursive: true, force: true }); }
}
