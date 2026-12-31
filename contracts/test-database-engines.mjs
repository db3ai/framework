import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { prepare } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || (options.length === 1 && options[0] === '--mysql')),
	'Usage: node contracts/test-database-engines.mjs GO_CHECKOUT RUST_CHECKOUT [--mysql]');

const mysql = options.includes('--mysql');
const dialect = mysql ? 'mysql' : 'mariadb';
const setting = mysql ? 'DB3_TEST_MYSQL_URL' : 'DB3_TEST_DATABASE_URL';
assert.ok(process.env[setting], `Set ${setting} to a disposable loopback ${dialect} server.`);
const endpoint = new URL(process.env[setting]);
assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && endpoint.hostname === '127.0.0.1',
	'Use a disposable database on 127.0.0.1.');
endpoint.protocol = 'mysql:';

const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = fileURLToPath(new URL('..', import.meta.url));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const scratch = 'db3_go_test_engine_' + randomBytes(8).toString('hex');
const databaseURL = new URL(endpoint);
databaseURL.pathname = '/db3_app_test';
const { hostname, port } = endpoint;
const user = decodeURIComponent(endpoint.username);
const password = decodeURIComponent(endpoint.password);
const address = `${hostname}:${port || '3306'}`;
const env = {
	...process.env,
	DB_CONNECTION: dialect, DATABASE_URL: databaseURL.href, DB3_CONTRACTS_DIR: contracts,
	DB3_TEST_DATABASE_URL: endpoint.href,
	DB3_TEST_DSN: `${user}:${password}@tcp(${address})/${scratch}`,
	OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
};

/** Runs the application package's database tests with its disposable namespace guard. */
function runTypeScript(...args) {
	prepare(`TypeScript ${dialect} database`, process.execPath, [
		'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', ...args,
	], resolve(typescript, 'packages/app'), env);
}

/** Runs one Rust fixture through the public database and migration APIs. */
function runRust(target, test) {
	prepare(`Rust ${dialect} ${test}`, 'cargo', [
		'test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', target, test, '--', '--ignored',
	], rust, env);
}

const admin = await createConnection({ host: hostname, port: Number(port || 3306), user, password, connectTimeout: 5_000 });
let created = false;
try {
	const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
	assert.equal(version.toLowerCase().includes('mariadb'), !mysql, 'Use the selected database engine.');
	await admin.query('CREATE DATABASE ??', [scratch]);
	created = true;

	runTypeScript('src/db/tests/record-lifecycle.integration.test.ts', 'src/db/tests/postgres-dialect.test.ts');
	if (mysql) {
		runTypeScript('src/db/tests/database-migrations.test.ts', '-t', 'requires MariaDB for generated migrations');
	} else {
		runTypeScript('src/db/tests/database-migrations.test.ts', 'src/db/tests/schema-generation.integration.test.ts', 'src/db/tests/migration-upgrade.integration.test.ts');
	}
	prepare(`Go ${dialect} record lifecycle`, 'go', [
		'test', '-count=1', '-v', './db', '-run', '^Test(SharedRecordLifecycle|PersistedRecordContract)$',
	], go, env);
	runRust('db_query_lifecycle', 'shared_record_lifecycle');
	prepare(`${dialect} vector storage`, process.execPath, [
		'contracts/test-vector-storage.mjs', go, rust, ...options,
	], typescript, env);

	if (!mysql) {
		prepare('Go model-driven schema generation', 'go', ['test', '-count=1', '-v', './db', '-run', '^TestSharedGeneratedSchema$'], go, env);
		prepare('Go authored migration upgrade', 'go', ['test', '-count=1', '-v', './db/migrations', '-run', '^TestSharedMigrationUpgrade$'], go, env);
		runRust('db_schema', 'shared_schema_generation');
		runRust('app_rollback', 'shared_migration_upgrade');
	}
	prepare(`Notes ${dialect} schema inspection`, process.execPath, [
		'contracts/test-notes-schema-inspection.mjs', go, rust, ...options,
	], typescript, env);
	if (!mysql) {
		prepare('Notes MariaDB migration adoption', process.execPath, [
			'contracts/test-notes-migration-baseline.mjs', go, rust,
		], typescript, env);
	}
	console.log(`Database contracts passed on ${dialect} ${version}.`);
} finally {
	try {
		if (created) await admin.query('DROP DATABASE ??', [scratch]);
	} finally {
		await admin.end();
	}
}
