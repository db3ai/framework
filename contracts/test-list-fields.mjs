import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'list', goTest: 'TestInteroperableStringLists', caseId: 'data.list-fields.v1',
});
const fields = {
	tags: 'review_tags',
	shortlist: 'shortlisted_tags',
	requiredTags: 'required_tags',
	disabled: 'disabled_tags',
	seeded: 'seeded_tags',
	suggested: 'suggested_tags',
};
const columns = Object.values(fields);

/** Checks the model-owned storage and supplies data created before the current field rules. */
async function inspectLists(admin, schema, edition) {
	const table = 'db3_list_review_' + edition;
	const [info] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const [[ddl]] = await admin.query('SHOW CREATE TABLE ??.??', [schema, table]);
	const create = ddl['Create Table'];
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	const stored = JSON.parse(settings.definition).fields;
	for (const [field, column] of Object.entries(fields)) {
		const metadata = info.find(entry => entry.Field === column);
		assert.equal(metadata?.Type, 'longtext');
		assert.equal(metadata?.Null, field === 'requiredTags' ? 'NO' : 'YES');
		assert.ok(metadata.Default === null || metadata.Default === 'NULL', edition + ' ' + column + ' SQL default');
		assert.match(create, new RegExp('json_valid\\(\\s*\x60?' + column + '\x60?\\s*\\)', 'i'));
		assert.equal(stored[column].type, 'json');
	}
	assert.equal(stored.review_tags.label, 'Review tags');
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query(
			'SELECT ' + columns.map(() => 'CAST(?? AS CHAR CHARACTER SET utf8mb4) AS ??').join(', ') + ' FROM ??.?? WHERE id=?',
			[...columns.flatMap(column => [column, column]), schema, table, entry.id],
		);
		const expected = { ...fixture.savedDefaults, ...entry.output };
		for (const [field, column] of Object.entries(fields)) {
			assert.equal(row[column], JSON.stringify(expected[field]), edition + ' ' + entry.id + ' ' + column);
		}
	}
	for (const entry of fixture.legacy) {
		const values = Object.keys(fields).map(field => Object.hasOwn(entry.raw, field)
			? entry.raw[field]
			: JSON.stringify(fixture.savedDefaults[field]));
		await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ?, ?, ?, ?, ?, ?)', [
			schema, table, columns, entry.id, ...values,
		]);
	}
}

await withModelFieldDatabase('list', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectLists(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions shared string list fields on ' + version + '.');
});
