import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { reportCompatibilityCase } from './notes-process-fixture.mjs';

/** Runs a field's shared fixture through source checkouts or freshly generated native starters. */
export async function modelFieldSuite({ name, goTest, caseId }) {
	const [go, rust, ...flags] = process.argv.slice(2);
	assert.ok(go && rust && (flags.length === 0 || flags.length === 1 && flags[0] === '--packaged'),
		`Usage: node contracts/test-${name}-fields.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]`);
	const packaged = flags.includes('--packaged');
	const contracts = fileURLToPath(new URL('.', import.meta.url));
	const root = fileURLToPath(new URL('..', import.meta.url));
	const fixturePath = `fixtures/${name}-fields-v1.json`;
	const source = await readFile(resolve(contracts, fixturePath), 'utf8');
	const fixture = JSON.parse(source);
	const testEnv = `DB3_TEST_${name.toUpperCase()}_FIELDS`;
	assert.equal(fixture.version, 1);
	/** Selects the fixture installed with the generated starter when testing local packages. */
	const fixturesFor = checkout => packaged ? resolve(checkout, 'framework-preview/contracts') : contracts;
	for (const directory of [fixturesFor(go), fixturesFor(rust)]) {
		assert.equal(await readFile(resolve(directory, fixturePath), 'utf8'), source);
	}
	return {
		fixture,
		/** Runs each framework's test command independently on the disposable database. */
		runPhase(phase, databaseURL) {
			const environment = {
				...process.env, DB3_CONTRACTS_DIR: contracts, DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL,
				[`${testEnv}_URL`]: databaseURL, [`${testEnv}_PHASE`]: phase,
				DB_POOL_MIN: '0', DB_POOL_MAX: '3', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
			};
			/**
			 * Requires an executed test in each phase. Go and Cargo can exit successfully
			 * with zero tests selected, which cannot prove a reciprocal read.
			 */
			function verify(edition, command, args, cwd, env, evidence) {
				if (phase === 'write') reportCompatibilityCase(caseId, edition, 'started');
				const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180_000 });
				assert.ifError(result.error);
				const diagnostics = `${result.stdout}${result.stderr}`.replaceAll(databaseURL, '[test database URL]');
				assert.ok(result.status === 0 && evidence.every(pattern => pattern.test(result.stdout)),
					`${edition} ${name} fields ${phase} did not pass:\n${diagnostics}`);
				if (phase === 'read') reportCompatibilityCase(caseId, edition, 'passed');
			}
			verify('TypeScript', process.execPath, [
				'--import', 'tsx', '--test', '--test-reporter=tap', `contracts/tests/${name}-fields.test.ts`,
			], root, environment, [/^# pass [1-9]\d*$/m, /^# skipped 0$/m, /^# todo 0$/m]);
			verify('Go', packaged ? 'sh' : 'go', [
				...(packaged ? ['scripts/go.sh'] : []), 'test', '-count=1', '-v',
				packaged ? 'github.com/db3ai/framework-go/db' : './db', '-run', `^${goTest}$`,
			], resolve(go), { ...environment, DB3_CONTRACTS_DIR: fixturesFor(go) },
			[new RegExp(`^--- PASS: ${goTest} `, 'm')]);
			verify('Rust', 'cargo', [
				'test', '--locked', ...(packaged ? [] : ['-p', 'db3-app']), '--no-default-features', '--test', `db_${name}_fields`, '--', '--ignored',
			], resolve(rust), { ...environment, DB3_CONTRACTS_DIR: fixturesFor(rust) },
			[/^test result: ok\. [1-9]\d* passed; 0 failed; 0 ignored;/m]);
		},
	};
}

/** Provisions a uniquely named loopback MariaDB schema and a user confined to that test. */
export async function withModelFieldDatabase(kind, run, { password = randomBytes(24).toString('hex') } = {}) {
	assert.match(kind, /^[a-z]+$/);
	const endpoint = new URL(process.env.DB3_TEST_DATABASE_URL);
	assert.ok(['mysql:', 'mariadb:'].includes(endpoint.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname),
		'Use a disposable loopback MariaDB.');
	const host = endpoint.hostname === 'localhost' ? '127.0.0.1' : endpoint.hostname.replace(/^\[|\]$/g, '');
	const admin = await createConnection({
		host, port: Number(endpoint.port || 3306), connectTimeout: 5000,
		user: decodeURIComponent(endpoint.username), password: decodeURIComponent(endpoint.password),
	});
	const schema = `db3_${kind}_${randomBytes(8).toString('hex')}`;
	const user = 'fixture_' + randomBytes(7).toString('hex');
	let createdDatabase = false;
	let createdUser = false;
	try {
		const [[{ version }]] = await admin.query('SELECT VERSION() AS version');
		assert.match(version, /MariaDB/i);
		await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [schema]);
		createdDatabase = true;
		await admin.query('CREATE USER ?@? IDENTIFIED BY ?', [user, host, password]);
		createdUser = true;
		await admin.query('GRANT ALL PRIVILEGES ON ??.* TO ?@?', [schema, user, host]);
		endpoint.protocol = 'mysql:';
		endpoint.hostname = host.includes(':') ? '[' + host + ']' : host;
		endpoint.username = user;
		endpoint.password = encodeURIComponent(password);
		endpoint.pathname = '/' + schema;
		endpoint.search = '';
		endpoint.hash = '';
		await run({ admin, schema, databaseURL: endpoint.href, version });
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
