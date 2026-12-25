import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { notesFixtureBinaries, notesWebRoles, prepare, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && (options.length === 0 || (options.length === 1 && options[0] === '--mysql')),
	'Usage: node contracts/test-notes-schema-inspection.mjs GO_CHECKOUT RUST_CHECKOUT [--mysql]');
const mysql = options.includes('--mysql');
const dialect = mysql ? 'mysql' : 'mariadb';
const setting = mysql ? 'DB3_TEST_MYSQL_URL' : 'DB3_TEST_DATABASE_URL';
const endpoint = new URL(process.env[setting]);
assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && endpoint.hostname === '127.0.0.1',
	`Set ${setting} to a disposable loopback ${dialect} database.`);
const fixture = JSON.parse(await readFile(new URL('fixtures/schema-inspection-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-schema-inspection-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const access = {
	host: endpoint.hostname, port: Number(endpoint.port || 3306),
	user: decodeURIComponent(endpoint.username), password: decodeURIComponent(endpoint.password),
	connectTimeout: 5_000,
};

/** Produces the scenario's required observation without consulting database or edition output. */
function expectedReport(scenario) {
	const observed = structuredClone(fixture.snapshot);
	for (const requirement of scenario.observations ?? []) {
		const table = observed.tables.find(candidate => candidate.name === requirement.table);
		const objects = requirement.collection ? table[requirement.collection] : observed.tables;
		const index = objects.findIndex(object => object.name === requirement.name);
		assert.ok(index >= 0, 'Scenario requires a snapshot object that does not exist');
		if (requirement.remove) objects.splice(index, 1);
		else Object.assign(objects[index], requirement.set);
	}
	return { schemaMatches: scenario.schemaMatches, compatible: scenario.compatible, observed };
}

/** Captures catalog and retained sample rows so an inspection cannot silently modify either. */
async function fingerprint(connection) {
	const tables = [];
	for (const { name } of fixture.snapshot.tables) {
		const [rows] = await connection.query('SHOW CREATE TABLE ??', [name]);
		tables.push(rows);
	}
	const [samples] = await connection.query(
		'SELECT n.body, a.label, CAST(a.payload AS CHAR) AS payload FROM inspect_notes n JOIN inspect_accounts a ON a.id=n.owner_id ORDER BY n.id',
	);
	assert.deepEqual(samples, [{ body: 'A shared draft', label: "O'Brien", payload: '{"state":"draft"}' }]);
	return { tables, samples };
}

/** Checks schema inspection through the real Notes maintenance command. */
async function exercise(admin, edition, snapshot) {
	const schema = 'notesinspect_' + randomBytes(6).toString('hex');
	const url = new URL(endpoint);
	url.protocol = 'mysql:';
	url.pathname = '/' + schema;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: 'http://127.0.0.1:3000', HOST: '127.0.0.1',
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB_CONNECTION: dialect, DATABASE_URL: url.toString(), DB3_DEMO_DATABASE_URL: url.toString(), DB3_DATABASE_DSN: '',
		DB_HOST: access.host, DB_PORT: String(access.port), DB_USER: access.user, DB_PASSWORD: access.password, DB_DATABASE: schema,
		DB3_DEMO_DATA_ROOT: resolve(root, edition.name), DB3_NOTES_FILES: resolve(root, edition.name, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', OPENROUTER_API_KEY: '', DB3_AI_API_KEY: '', XAI_API_KEY: '',
		GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', AI_PROVIDER_CHAIN: '', AI_PROVIDERS: '',
		DB3_NOTES_SUMMARY_PROVIDERS: '', DB3_NOTES_ASSISTANT_PROVIDERS: '', QUEUE_DRIVER: 'database',
		QUEUE_CONNECTION: 'database', QUEUE_WORKER: 'false', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;

	await admin.query('CREATE DATABASE ??', [schema]);
	let connection;
	try {
		if (mysql) {
			for (const configuredDialect of ['mysql', 'mariadb']) {
				const label = `${edition.name} inspected MySQL with DB_CONNECTION=${configuredDialect}`;
				const result = inspect(edition, snapshot, { ...env, DB_CONNECTION: configuredDialect });
				assert.ifError(result.error);
				assert.equal(result.status, 1, label + '\n' + result.stdout + result.stderr);
				assert.match(result.stderr, /schema inspection.*(?:requires MariaDB|supports MariaDB only)/i, label);
				assert.equal(result.stdout.trim(), '', label + ' emitted a MariaDB catalog report');
			}
			const [rows] = await admin.query('SHOW TABLES FROM ??', [schema]);
			assert.deepEqual(rows, [], edition.name + ' changed an empty database during MySQL inspection');
			console.log(edition.name + ' rejected MariaDB schema inspection on MySQL.');
			return [];
		}
		prepare(edition.name + ' Notes migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, env);
		connection = await createConnection({ ...access, database: schema });
		for (const statement of fixture.prepare) await connection.query(statement);
		const reports = [];
		for (const scenario of fixture.cases) {
			for (const statement of scenario.change ?? []) await connection.query(statement);
			const before = await fingerprint(connection);
			const label = edition.name + ' ' + scenario.label;
			const result = inspect(edition, snapshot, env);
			assert.ifError(result.error);
			assert.equal(result.status, scenario.schemaMatches ? 0 : 1, label + '\n' + result.stderr);
			assert.ok(result.stdout.trim().startsWith('{'), label + '\n' + result.stderr);
			const report = JSON.parse(result.stdout);
			assert.deepEqual(report, expectedReport(scenario), label);
			assert.deepEqual(await fingerprint(connection), before, label + ' modified catalog or sample rows');
			reports.push(report);
			for (const statement of scenario.restore ?? []) await connection.query(statement);
		}
		console.log(edition.name + ' Notes matched ' + reports.length + ' schema inspection cases');
		return reports;
	} finally {
		try { await connection?.end(); } finally { await admin.query('DROP DATABASE ??', [schema]); }
	}
}

/** Captures an inspection command's JSON output and process result. */
function inspect(edition, snapshot, env) {
	return spawnSync(edition.command, [...edition.prefix, 'db:schema-inspect', snapshot], {
		cwd: edition.cwd, env, encoding: 'utf8', timeout: 45_000,
	});
}

let admin;
try {
	const snapshot = resolve(root, 'schema.snapshot.json');
	const unordered = mysql ? { ...fixture.snapshot, tables: [] } : structuredClone(fixture.snapshot);
	unordered.tables.reverse();
	for (const table of unordered.tables) {
		table.columns.reverse();
		table.indexes.reverse();
	}
	await writeFile(snapshot, JSON.stringify(unordered));
	admin = await createConnection(access);
	const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
	assert.equal(version.toLowerCase().includes('mariadb'), !mysql, 'Use the selected database engine.');
	const migrations = { TypeScript: 'db:migrate', Go: '-migrate', Rust: '--migrate' };
	let reference;
	for (const role of notesWebRoles(go, rust, notesFixtureBinaries(go, rust, root))) {
		await verifyCompatibilityCase('data.live-schema-inspection.v1', role.name, async () => {
			const observed = await exercise(admin, { ...role, migrate: migrations[role.name] }, snapshot);
			if (reference) assert.deepEqual(observed, reference);
			else reference = observed;
		});
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
