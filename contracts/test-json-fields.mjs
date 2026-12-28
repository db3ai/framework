import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'json', goTest: 'TestInteroperableJSONFields', caseId: 'data.json-legacy.v1',
});
const keys = ['settings', 'outcome', 'checkpoint', 'report'];
const physical = ['settings_doc', 'review_result', 'checkpoint_doc', 'report_doc'];
const rawColumns = physical.map(() => 'CAST(?? AS CHAR CHARACTER SET utf8mb4) AS ??').join(', ');
const largeValue = { evidence: fixture.largeReport.unit.repeat(fixture.largeReport.repeat) };

/** Confirms the actual SQL types, state of raw nulls, and compact JSON values written by an edition. */
async function inspectReviews(admin, schema, edition) {
	const table = `db3_json_reviews_${edition}`;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const [[ddl]] = await admin.query('SHOW CREATE TABLE ??.??', [schema, table]);
	const create = ddl['Create Table'];
	for (const [name, type, nullable, json] of [
		['settings_doc', 'longtext', 'NO', true], ['review_result', 'longtext', 'YES', true],
		['checkpoint_doc', 'text', 'YES', false], ['report_doc', 'longtext', 'YES', false],
	]) {
		const column = columns.find(column => column.Field === name);
		assert.equal(column?.Type, type, `${edition} ${name}`);
		assert.equal(column.Null, nullable);
		assert.ok(column.Default === null || column.Default === 'NULL', `${edition} ${name} has a SQL default`);
		assert.equal(new RegExp('json_valid\\(\\s*`?' + name + '`?\\s*\\)', 'i').test(create), json, `${edition} ${name} JSON constraint`);
	}
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	for (const name of physical) assert.equal(JSON.parse(settings.definition).fields[name].type, 'json');
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query(`SELECT ${rawColumns} FROM ??.?? WHERE id=?`, [
			...physical.flatMap(name => [name, name]), schema, table, entry.id,
		]);
		assert.ok(row, `${edition} ${entry.id} is missing`);
		for (const [i, field] of keys.entries()) {
			const expected = field === 'report' && entry.largeReport ? largeValue : entry.stored[field];
			const text = row[physical[i]];
			if (expected === null) assert.equal(text, null, `${edition} stored SQL NULL for ${field}`);
			else assert.deepEqual(JSON.parse(text), expected, `${edition} ${entry.id} ${field}`);
		}
		if (entry.largeReport) assert.ok(Buffer.byteLength(row.report_doc) > 65_535);
	}
	await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ?, ?, ?, ?)', [
		schema, table, physical, fixture.legacy.id, ...keys.map(name => fixture.legacy.documents[name]),
	]);
	await admin.query('INSERT INTO ??.?? (id, settings_doc, report_doc) VALUES (?, ?, ?)', [
		schema, table, fixture.invalidLegacy.id, '{}', fixture.invalidLegacy.report,
	]);
	const lookup = fixture.documentLookup;
	for (const [id, expected] of [[lookup.id, lookup.encoded], [lookup.decodedID, lookup.decodedEncoded]]) {
		const [[stored]] = await admin.query('SELECT ' + rawColumns + ' FROM ??.?? WHERE id=?', [
			...physical.flatMap(name => [name, name]), schema, table, id,
		]);
		for (const name of physical) {
			assert.equal(stored[name], expected, edition + ' stored different predicate bytes in ' + name + ' for ' + id);
		}
	}
	for (const [id, document] of [
		[lookup.legacy, lookup.encoded], [lookup.legacyReordered, lookup.reordered], [lookup.legacySpaced, lookup.spaced],
	]) {
		await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ?, ?, ?, ?)', [
			schema, table, physical, id, ...physical.map(() => document),
		]);
	}
}

await withModelFieldDatabase('json', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectReviews(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log(`All three editions shared native and text-backed JSON fields on ${version}.`);
});
