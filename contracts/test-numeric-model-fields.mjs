import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare, reportCompatibilityCase } from './notes-process-fixture.mjs';
import { withModelFieldDatabase } from './model-field-database.mjs';

const [go, rust, ...flags] = process.argv.slice(2);
assert.ok(go && rust && (flags.length === 0 || flags.length === 1 && flags[0] === '--packaged'),
	'Usage: node contracts/test-numeric-model-fields.mjs GO_CHECKOUT RUST_CHECKOUT [--packaged]');
const packaged = flags.includes('--packaged');
const caseId = 'data.numeric-legacy.v1';
const fixturePath = 'fixtures/numeric-model-fields-v2.json';
const fixtureSource = await readFile(new URL(fixturePath, import.meta.url), 'utf8');
const fixture = JSON.parse(fixtureSource);
assert.equal(fixture.version, 2);
const generatedPath = 'fixtures/generated-numeric-ids-v1.json';
const generatedSource = await readFile(new URL(generatedPath, import.meta.url), 'utf8');
const generated = JSON.parse(generatedSource);
assert.equal(generated.version, 1);
const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = fileURLToPath(new URL('..', import.meta.url));
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contracts;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contracts;
if (packaged) {
	for (const directory of [goContracts, rustContracts]) {
		assert.equal(await readFile(resolve(directory, fixturePath), 'utf8'), fixtureSource, 'Generate both projects from the current fixture.');
		assert.equal(await readFile(resolve(directory, generatedPath), 'utf8'), generatedSource, 'Generate both projects from the current key fixture.');
	}
}
/** Runs the public model API in each edition as an independent producer or reader. */
function runPhase(phase, databaseURL) {
	const environment = {
		...process.env, DB3_CONTRACTS_DIR: contracts, DB_CONNECTION: 'mariadb', DATABASE_URL: databaseURL,
		DB3_TEST_NUMERIC_FIELDS_URL: databaseURL, DB3_TEST_NUMERIC_FIELDS_PHASE: phase,
		DB_POOL_MIN: '0', DB_POOL_MAX: '3', OPENAI_API_KEY: '', DB3_AI_API_KEY: '',
	};
	/** Reports a complete edition only after its read phase checks the shared rows. */
	function verify(edition, command, args, cwd, env) {
		if (phase === 'write') reportCompatibilityCase(caseId, edition, 'started');
		prepare(`${edition} numeric fields ${phase}`, command, args, cwd, env);
		if (phase === 'read') reportCompatibilityCase(caseId, edition, 'passed');
	}
	verify('TypeScript', process.execPath, [
		'--import', 'tsx', '--test', 'contracts/tests/numeric-model-fields.test.ts', 'contracts/tests/generated-numeric-ids.test.ts',
	], typescript, environment);
	verify('Go', packaged ? 'sh' : 'go', [
		...(packaged ? ['scripts/go.sh'] : []),
		'test', '-count=1', '-v', packaged ? 'github.com/db3ai/framework-go/db' : './db',
		'-run', '^Test(InteroperableNumericModelFields|NumericModelFields|InteroperableGeneratedNumericIDs)$',
	], resolve(go), { ...environment, DB3_CONTRACTS_DIR: goContracts });
	verify('Rust', 'cargo', [
		'test', '--locked', ...(packaged ? [] : ['-p', 'db3-app']), '--no-default-features', '--test', 'db_numeric_fields', '--', '--ignored',
	], resolve(rust), { ...environment, DB3_CONTRACTS_DIR: rustContracts });
}

/** Checks physical schema, SQL defaults and stored scalars independently of model projection. */
async function inspectTable(admin, schema, edition) {
	const table = 'db3_numeric_review_' + edition;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const expected = [
		['is_enabled', /^tinyint(?:\(\d+\))?$/, 'NO', 0],
		['review_count', /^int(?:\(\d+\))?$/, 'NO', 2],
		['delivery_cursor', /^bigint(?:\(\d+\))? unsigned$/, 'NO', 0],
		['legacy_flag', /^tinyint(?:\(\d+\))?$/, 'YES', 1],
		['legacy_count', /^int(?:\(\d+\))?$/, 'YES', 9],
		['confidence', /^decimal\(4,3\)$/, 'NO', '0.664'],
		['log_position', /^decimal\(15,0\)$/, 'YES', null],
		['delta', /^decimal\(12,4\)$/, 'YES', '-0.0035'],
		['measurement', /^decimal\(20,4\)$/, 'NO', '0.0000'],
	];
	for (const [name, type, nullable, fallback] of expected) {
		const column = columns.find(column => column.Field === name);
		assert.ok(column, edition + ' is missing ' + name);
		assert.match(column.Type, type);
		assert.equal(column.Null, nullable);
		assert.equal(String(column.Default), String(fallback));
	}
	const names = expected.map(([name]) => name);
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query('SELECT ?? FROM ??.?? WHERE id=?', [names, schema, table, entry.id]);
		assert.deepEqual(row, entry.storage, `${edition} stored row ${entry.id}`);
	}
	await admin.query('INSERT INTO ??.?? (id) VALUES (?)', [schema, table, fixture.defaultRow]);
	const [[defaults]] = await admin.query('SELECT ?? FROM ??.?? WHERE id=?', [names, schema, table, fixture.defaultRow]);
	assert.deepEqual(defaults, fixture.defaultStorage);
	const legacy = fixture.legacyRow;
	await admin.query('INSERT INTO ??.?? (id, review_count, confidence, measurement) VALUES (?, ?, ?, ?)',
		[schema, table, legacy.id, legacy.count, legacy.confidence, legacy.measurement]);
	// Older writers can have stored a noncanonical nonzero value in a Boolean column.
	await admin.query('UPDATE ??.?? SET legacy_flag=-2 WHERE id=?', [schema, table, fixture.cases.at(-1).id]);
}

/** Checks generation on the parent schema and seeds a legacy zero ID for reciprocal reads. */
async function inspectGeneratedKeys(admin, schema, edition) {
	const reviews = 'db3_gen_reviews_' + edition;
	const entries = 'db3_gen_entries_' + edition;
	const [parent] = await admin.query('SHOW COLUMNS FROM ??.?? WHERE Field=?', [schema, reviews, 'review_number']);
	const [child] = await admin.query('SHOW COLUMNS FROM ??.?? WHERE Field=?', [schema, entries, 'review_number']);
	assert.equal(parent[0]?.Extra, 'auto_increment');
	assert.match(parent[0].Type, /^bigint(?:\(\d+\))? unsigned$/);
	assert.equal(parent[0].Key, 'PRI');
	assert.equal(child[0]?.Extra, '');
	assert.equal(child[0].Type, parent[0].Type);
	const [[linked]] = await admin.query('SELECT review_number FROM ??.?? WHERE id=?', [schema, entries, generated.entryId]);
	assert.equal(linked.review_number, generated.first.id);
	if (edition !== 'typescript') {
		const [[wide]] = await admin.query('SELECT CAST(id AS CHAR) AS id FROM ??.??', [schema, 'db3_gen_wide_' + edition]);
		assert.equal(wide.id, generated.nativeWideId);
	}
	const [[{ mode }]] = await admin.query('SELECT @@SESSION.sql_mode AS mode');
	const preserveZero = [...new Set([...mode.split(',').filter(Boolean), 'NO_AUTO_VALUE_ON_ZERO'])].join(',');
	try {
		await admin.query('SET SESSION sql_mode = ?', [preserveZero]);
		await admin.query('INSERT INTO ??.?? (review_number, label) VALUES (0, ?)', [schema, reviews, generated.legacyLabel]);
	} finally {
		await admin.query('SET SESSION sql_mode = ?', [mode]);
	}
}

await withModelFieldDatabase('numeric', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) {
		await inspectTable(admin, schema, edition);
		await inspectGeneratedKeys(admin, schema, edition);
	}
	runPhase('read', databaseURL);
	console.log(`All three editions read each other's numeric fields and database-generated identities on ${version}.`);
});
