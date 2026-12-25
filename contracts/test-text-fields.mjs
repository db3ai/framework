import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'text', goTest: 'TestInteroperableTextFields', caseId: 'data.text-fields.v1',
});
const fields = {
	title: { column: 'review_title', type: 'varchar(' + fixture.titleLength + ')' },
	body: { column: 'review_body', type: 'longtext' },
	verbatim: { column: 'quote_text', type: 'longtext' },
	seeded: { column: 'seeded_label', type: 'varchar(36)' },
	suggested: { column: 'suggested_label', type: 'varchar(40)' },
	draft: { column: 'draft_body', type: 'longtext' },
	report: { column: 'report_body', type: 'longtext' },
	emptyOnly: { column: 'empty_label', type: 'varchar(0)' },
};
const longReport = fixture.largeText.unit.repeat(fixture.largeText.count);
assert.ok(Buffer.byteLength(longReport) > 65_535);

/** Checks the physical schema and text each producer saved, then imports untouched legacy values. */
async function inspectText(admin, schema, edition) {
	const table = 'db3_text_review_' + edition;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	const published = JSON.parse(settings.definition).fields;
	for (const [name, spec] of Object.entries(fields)) {
		const metadata = columns.find(entry => entry.Field === spec.column);
		assert.equal(metadata?.Type, spec.type, edition + ' ' + spec.column);
		assert.equal(metadata?.Null, ['title', 'body'].includes(name) ? 'NO' : 'YES');
		if (name !== 'seeded') {
			assert.ok(metadata.Default === null || metadata.Default === 'NULL', edition + ' ' + spec.column + ' SQL default');
		}
		assert.equal(published[spec.column].type, spec.type === 'longtext' ? 'longText' : undefined);
	}
	assert.equal(published.review_title.label, 'Review title');
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query('SELECT * FROM ??.?? WHERE id=?', [schema, table, entry.id]);
		const expected = { ...fixture.savedDefaults, ...entry.output, ...entry.stored };
		if (entry.id === fixture.largeText.id) expected.report = longReport;
		for (const [name, spec] of Object.entries(fields)) {
			assert.ok(row[spec.column] === expected[name], edition + ' ' + entry.id + ' ' + spec.column);
		}
	}
	for (const entry of fixture.legacy) {
		const values = Object.entries(entry.raw);
		const columns = values.map(([name]) => fields[name].column);
		const placeholders = values.map(() => '?').join(', ');
		await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ' + placeholders + ')', [
			schema, table, columns, entry.id, ...values.map(([, value]) => value),
		]);
	}
	const [implicit] = fixture.legacy.filter(entry => !Object.hasOwn(entry.raw, 'seeded'));
	const [[storedDefault]] = await admin.query('SELECT seeded_label FROM ??.?? WHERE id=?', [schema, table, implicit.id]);
	assert.equal(storedDefault.seeded_label, fixture.defaults.seeded);
}

await withModelFieldDatabase('text', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectText(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions shared string and long-text fields on ' + version + '.');
});
