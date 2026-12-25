import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
assert.ok(go && rust && (flags.length === 0 || flags.length === 1 && flags[0] === '--packaged'),
	'Usage: node contracts/test-table-designs.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packaged = flags.includes('--packaged');
assert.equal(Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP), packaged,
	'Use the compatibility gate to select the installed TypeScript package.');
const caseId = 'data.table-design-files.v1';
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');
const fixture = 'fixtures/table-design-v1.json';
const content = await readFile(resolve(contracts, fixture), 'utf8');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Supply a disposable MariaDB account on IPv4 loopback.');
const user = decodeURIComponent(database.username);
const password = decodeURIComponent(database.password);
const host = database.hostname;
const port = Number(database.port || 3306);
database.pathname = '/db3_app_test';
const env = {
	...process.env, NODE_ENV: 'test', DB_CONNECTION: 'mariadb', DATABASE_URL: database.href,
	DB_TEST_DATABASE_PREFIX: 'db3_app_test', DB_DATABASE: 'db3_app_test',
	OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
};

/** Verifies that generated projects exercise the exact same table files as the source. */
async function fixturesFor(checkout) {
	const directory = packaged ? resolve(checkout, 'framework-preview/contracts') : contracts;
	assert.equal(await readFile(resolve(directory, fixture), 'utf8'), content);
	return directory;
}

/** Rejects a skipped probe even if the language's test runner exits successfully. */
function verify(command, args, cwd, environment, expected) {
	const result = spawnSync(command, args, { cwd, env: environment, encoding: 'utf8', timeout: 130_000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	for (const evidence of expected) assert.match(result.stdout, evidence);
}

/** Exercises the existing framework tests with the dependency tree selected by this gate. */
async function verifyTypeScript() {
	const working = await mkdtemp(resolve(tmpdir(), 'db3-table-design-tests-'));
	try {
		const modules = resolve(packaged ? typescriptNotesProject().cwd : typescript, 'node_modules');
		await symlink(modules, resolve(working, 'node_modules'), 'dir');
		await copyFile(resolve(typescript, 'packages/app/src/db/tests/table-files.test.ts'), resolve(working, 'table-files.test.ts'));
		await writeFile(resolve(working, 'vitest.config.mjs'), 'export default { test: { execArgv: ["--import", "tsx"], maxWorkers: 1 } };\n');
		verify(process.execPath, [resolve(modules, 'vitest/vitest.mjs'), 'run', '--reporter=verbose', 'table-files.test.ts'], working,
			{ ...env, DB3_CONTRACTS_DIR: contracts }, [/writes the shared table designs at their canonical revisions/, /migrates and reads the shared Notes review tables/, /5 passed|5 tests/]);
	} finally {
		await rm(working, { recursive: true, force: true });
	}
}

/** Gives Go's generated-database test a disposable control schema for its initial connection. */
async function verifyGo() {
	const fixtureDir = await fixturesFor(go);
	const admin = await createConnection({ host, port, user, password, connectTimeout: 5_000 });
	const control = 'db3_go_test_design_' + randomBytes(6).toString('hex');
	let created = false;
	try {
		await admin.query('CREATE DATABASE ??', [control]);
		created = true;
		const dsn = `${user}:${password}@tcp(${host}:${port})/${control}?parseTime=true`;
		verify(packaged ? 'sh' : 'go', [
			...(packaged ? ['scripts/go.sh'] : []), 'test', '-count=1', '-v',
			packaged ? 'github.com/db3ai/framework-go/db' : './db', '-run', '^TestShared(TableDesignFiles|DesignedTableMigrations)$',
		], resolve(go), { ...env, DB3_TEST_DSN: dsn, DB3_CONTRACTS_DIR: fixtureDir },
		[/--- PASS: TestSharedTableDesignFiles/, /--- PASS: TestSharedDesignedTableMigrations/]);
	} finally {
		try { if (created) await admin.query('DROP DATABASE ??', [control]); }
		finally { await admin.end(); }
	}
}

await verifyCompatibilityCase(caseId, 'TypeScript', verifyTypeScript);
await verifyCompatibilityCase(caseId, 'Go', verifyGo);
await verifyCompatibilityCase(caseId, 'Rust', async () => verify('cargo', [
	'test', '--locked', '-p', 'db3-demo', '--no-default-features', '--test', 'db_table_design', '--', '--ignored',
], resolve(rust), { ...env, DB3_CONTRACTS_DIR: await fixturesFor(rust) },
[/shared_table_design_files \.\.\. ok/, /shared_designed_table_migrations \.\.\. ok/]));
