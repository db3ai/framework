import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withModelFieldDatabase } from './model-field-database.mjs';
import { prepare, reportCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, mode, ...extra] = process.argv.slice(2);
assert.ok(go && rust && extra.length === 0 && [undefined, '--packaged-go', '--packaged'].includes(mode),
	'Usage: node contracts/test-encrypted-json.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged-go|--packaged]');
const packagedGo = mode === '--packaged' || mode === '--packaged-go';
const packagedRust = mode === '--packaged';
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = fileURLToPath(new URL('..', import.meta.url));
const fixturePath = 'fixtures/encrypted-json-v2.json';
const caseId = 'auth.encrypted-model-fields.v1';
const source = await readFile(resolve(contracts, fixturePath), 'utf8');
const fixture = JSON.parse(source);
assert.equal(fixture.version, 2);

/** Selects the copied fixture when a starter consumes a packaged edition. */
function fixtureRoot(checkout, packaged) {
	return packaged ? resolve(checkout, 'framework-preview/contracts') : contracts;
}

const goContracts = fixtureRoot(go, packagedGo);
const rustContracts = fixtureRoot(rust, packagedRust);
for (const directory of [goContracts, rustContracts]) {
	assert.equal(await readFile(resolve(directory, fixturePath), 'utf8'), source);
}

/** Runs each edition's public model API as an independent writer or reader. */
function runPhase(phase, databaseURL) {
	const environment = {
		...process.env, DB3_CONTRACTS_DIR: contracts, DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL,
		DB3_TEST_ENCRYPTED_URL: databaseURL, DB3_TEST_ENCRYPTED_PHASE: phase, DB_POOL_MIN: '0', DB_POOL_MAX: '3',
		OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
	};
	/** Records the edition only after it has read the independent writers' stored values. */
	function verify(edition, command, args, cwd, env) {
		if (phase === 'write') reportCompatibilityCase(caseId, edition, 'started');
		prepare(`${edition} encrypted JSON ${phase}`, command, args, cwd, env);
		if (phase === 'read') reportCompatibilityCase(caseId, edition, 'passed');
	}
	verify('TypeScript', process.execPath, [
		'--import', 'tsx', '--test', 'contracts/tests/encrypted-json.test.ts',
	], typescript, environment);
	verify('Go', packagedGo ? 'sh' : 'go', [
		...(packagedGo ? ['scripts/go.sh'] : []), 'test', '-count=1', '-v',
		packagedGo ? 'github.com/db3ai/framework-go/db' : './db', '-run', '^TestInteroperableEncryptedJSON$',
	], resolve(go), { ...environment, DB3_CONTRACTS_DIR: goContracts });
	verify('Rust', 'cargo', [
		'test', '--locked', ...(packagedRust ? [] : ['-p', 'db3-app']), '--no-default-features',
		'--test', 'db_encrypted_json', '--', '--ignored',
	], resolve(rust), { ...environment, DB3_CONTRACTS_DIR: rustContracts });
}

/** Verifies the migrated schema and public metadata before arranging reciprocal reads. */
async function inspectStorage(admin, schema) {
	const sealed = new Map();
	for (const [edition, id] of Object.entries(fixture.ids)) {
		const table = 'db3_encrypted_wire_' + edition;
		const [columns] = await admin.query('SHOW FULL COLUMNS FROM ??.??', [schema, table]);
		assert.ok(columns.some(column => column.Field === 'integration_config' && column.Type === 'longtext' && column.Null === 'NO'));
		assert.ok(columns.some(column => column.Field === 'backup_config' && column.Type === 'longtext' && column.Null === 'YES'));
		const [indexes] = await admin.query('SHOW INDEX FROM ??.??', [schema, table]);
		assert.deepEqual(indexes.map(index => index.Column_name), ['id'], edition);

		const [[settings]] = await admin.query('SELECT definition FROM ??.db3_tables WHERE name=?', [schema, table]);
		const published = JSON.parse(settings.definition).fields;
		assert.ok(Object.hasOwn(published, 'label'), edition + ' publishes its public field');
		assert.ok(!Object.hasOwn(published, 'integration_config') && !Object.hasOwn(published, 'backup_config'), edition);

		const [[row]] = await admin.query('SELECT label, integration_config, backup_config FROM ??.?? WHERE id=?', [schema, table, id]);
		assert.equal(row.label, 'renamed');
		assert.equal(row.backup_config, null);
		assert.ok(row.integration_config.startsWith('security:1:aes-256-gcm:'), 'the model stored the portable encryption envelope');
		assert.ok(!row.integration_config.includes(fixture.rotated.token), 'storage exposed the synthetic token');
		sealed.set(edition, row.integration_config);
		await admin.query('UPDATE ??.?? SET backup_config=integration_config WHERE id=?', [schema, table, id]);
	}
	assert.equal(new Set(sealed.values()).size, 3, 'each writer issued a fresh encrypted envelope');
	await admin.query('INSERT INTO ??.?? (id, label, integration_config) VALUES (?, ?, ?)', [
		schema, 'db3_encrypted_wire_go', fixture.wrongTableId, 'copied', sealed.get('typescript'),
	]);
}

await withModelFieldDatabase('encrypted', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	await inspectStorage(admin, schema);
	runPhase('read', databaseURL);
	console.log(`All three editions passed encrypted JSON schema, request rules, clearing and reciprocal reads on ${version}.`);
});
