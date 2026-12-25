import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { prepare, reportCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
assert.ok(go && rust && new Set(flags).size === flags.length && flags.every(flag => ['--mysql', '--packaged'].includes(flag)),
	'Usage: node contracts/test-vector-storage.mjs GO_CHECKOUT RUST_CHECKOUT [--mysql] [--packaged]');
const packaged = flags.includes('--packaged');
const caseId = 'data.native-vector-storage.v1';
const dialects = flags.includes('--mysql') ? ['mysql'] : ['mariadb'];
if (dialects[0] === 'mariadb' && process.env.DB3_COMPATIBILITY_EVIDENCE === '1' && process.env.DB3_TEST_MYSQL_URL) dialects.push('mysql');
const fixturePath = 'fixtures/vector-dialects-v2.json';
const fixtureSource = await readFile(new URL(fixturePath, import.meta.url), 'utf8');
const fixture = JSON.parse(fixtureSource);
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = resolve(contracts, '..');

/** Selects the fixture shipped in a fresh native project. */
function fixtureRoot(checkout) {
	return packaged ? resolve(checkout, 'framework-preview/contracts') : contracts;
}

for (const checkout of [go, rust]) {
	assert.equal(await readFile(resolve(fixtureRoot(checkout), fixturePath), 'utf8'), fixtureSource);
}

/** Runs each writer or reader with the framework resolved by its current project. */
function runPhase(endpoint, dialect, phase) {
	const environment = {
		...process.env, DB_CONNECTION: dialect, DATABASE_URL: endpoint.href,
		DB3_TEST_VECTOR_URL: endpoint.href, DB3_TEST_VECTOR_PHASE: phase, DB_POOL_MIN: '0', DB_POOL_MAX: '3',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
	};
	/** Reports success only after an edition reads all writers on the last engine. */
	function verify(edition, command, args, cwd, directory) {
		if (phase === 'write' && dialect === dialects[0]) reportCompatibilityCase(caseId, edition, 'started');
		prepare(`${edition} ${dialect} vector ${phase}`, command, args, cwd, { ...environment, DB3_CONTRACTS_DIR: directory });
		if (phase === 'read' && dialect === dialects.at(-1)) reportCompatibilityCase(caseId, edition, 'passed');
	}
	verify('TypeScript', process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/vector-dialects.test.ts'], typescript, contracts);
	verify('Go', packaged ? 'sh' : 'go', [
		...(packaged ? ['scripts/go.sh'] : []), 'test', '-count=1', '-v',
		packaged ? 'github.com/db3ai/framework-go/db' : './db', '-run', '^Test(SharedVectorDialect|InteroperableVectorStorage)$',
	], resolve(go), fixtureRoot(go));
	verify('Rust', 'cargo', ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--test', 'db_vector_fields', '--', '--ignored'], resolve(rust), fixtureRoot(rust));
}

/** Checks bytes, nullable storage, and native index definitions independently of model hydration. */
async function inspectVectors(admin, schema, indexed) {
	for (const [edition, id] of Object.entries(fixture.ids)) {
		const table = 'db3_vector_wire_' + edition;
		const [rows] = await admin.query(`SELECT id, LOWER(HEX(CAST(embedding AS BINARY))) AS encoded,
			backup_vector IS NULL AS cleared, LOWER(HEX(CAST(private_vector AS BINARY))) AS privateEncoded
			FROM ??.??`, [schema, table]);
		assert.deepEqual(rows.map(row => [row.id, row.encoded, Number(row.cleared), row.privateEncoded]),
			[[id, fixture.savedHex, 1, fixture.initialHex]], edition);
		const [indexes] = await admin.query('SHOW INDEX FROM ??.??', [schema, table]);
		const vectors = indexes.filter(index => index.Index_type.toLowerCase() === 'vector');
		assert.deepEqual(vectors.map(index => [index.Key_name, index.Column_name]),
			indexed ? [[fixture.indexName, 'embedding']] : [], edition);
		assert.ok(indexes.every(index => ['id', 'embedding'].includes(index.Column_name)), edition);
	}
}

/** Runs reciprocal writes and reads against one real disposable server with a scoped SQL account. */
async function verifyStorage(dialect) {
	const mysql = dialect === 'mysql';
	const setting = mysql ? 'DB3_TEST_MYSQL_URL' : 'DB3_TEST_DATABASE_URL';
	assert.ok(process.env[setting], `Set ${setting} to a disposable database login.`);
	const endpoint = new URL(process.env[setting]);
	assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname),
		'Use a disposable loopback database.');
	const host = endpoint.hostname === 'localhost' ? '127.0.0.1' : endpoint.hostname.replace(/^\[|\]$/g, '');
	const socketPath = mysql ? process.env.DB3_TEST_MYSQL_SOCKET : undefined;
	const admin = await createConnection({
		host, port: Number(endpoint.port || 3306), socketPath, connectTimeout: 5000,
		user: decodeURIComponent(endpoint.username), password: decodeURIComponent(endpoint.password),
	});
	const schema = 'db3_vector_' + randomBytes(8).toString('hex');
	const user = 'fixture_' + randomBytes(7).toString('hex');
	const password = randomBytes(24).toString('hex');
	let createdDatabase = false;
	let createdUser = false;
	try {
		const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
		assert.equal(version.toLowerCase().includes('mariadb'), !mysql, 'Use the corresponding database engine.');
		await admin.query('CREATE DATABASE ??', [schema]);
		createdDatabase = true;
		await admin.query('CREATE USER ?@? IDENTIFIED BY ?', [user, host, password]);
		createdUser = true;
		await admin.query('GRANT ALL PRIVILEGES ON ??.* TO ?@?', [schema, user, host]);
		endpoint.protocol = 'mysql:';
		endpoint.hostname = host.includes(':') ? '[' + host + ']' : host;
		endpoint.username = user;
		endpoint.password = password;
		endpoint.pathname = '/' + schema;
		endpoint.search = '';
		endpoint.hash = '';
		runPhase(endpoint, dialect, 'write');
		await inspectVectors(admin, schema, fixture.dialects.find(entry => entry.name === dialect).indexes);
		runPhase(endpoint, dialect, 'read');
		console.log(`All three editions passed vector field options and reciprocal reads on ${dialect} ${version}.`);
	} finally {
		try {
			if (createdUser) await admin.query('DROP USER ?@?', [user, host]);
		} finally {
			try {
				if (createdDatabase) await admin.query('DROP DATABASE ??', [schema]);
			} finally {
				await admin.end();
			}
		}
	}
}

for (const dialect of dialects) await verifyStorage(dialect);
