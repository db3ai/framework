import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'email', goTest: 'TestInteroperableEmailFields', caseId: 'data.email-fields.v1',
});
const fields = {
	contact: { column: 'contact_email', width: 255, required: true },
	backup: { column: 'backup_email', width: 255 },
	casePreserving: { column: 'case_email', width: 40 },
	verbatim: { column: 'verbatim_email', width: 255 },
	limited: { column: 'limited_email', width: fixture.limitedWidth, required: true },
	seeded: { column: 'seeded_email', width: 255 },
	suggested: { column: 'suggested_email', width: 255 },
};
const longAddress = fixture.longAddress.local.repeat(fixture.longAddress.repeat) + fixture.longAddress.suffix;
assert.equal(longAddress.length, 255);

/** Checks exact output bytes and column settings before importing older contacts. */
async function inspectEmail(admin, schema, edition) {
	const table = 'db3_email_review_' + edition;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	const published = JSON.parse(settings.definition).fields;
	for (const [name, spec] of Object.entries(fields)) {
		const metadata = columns.find(entry => entry.Field === spec.column);
		assert.equal(metadata?.Type, 'varchar(' + spec.width + ')', edition + ' ' + spec.column);
		assert.equal(metadata?.Null, spec.required ? 'NO' : 'YES');
		if (name !== 'seeded') {
			assert.ok(metadata.Default === null || metadata.Default === 'NULL', edition + ' ' + spec.column + ' SQL default');
		}
		assert.equal(published[spec.column].type, 'email');
	}
	assert.equal(published.contact_email.label, 'Review contact');
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query('SELECT * FROM ??.?? WHERE id=?', [schema, table, entry.id]);
		const expected = { ...fixture.savedDefaults, ...entry.output, ...entry.stored };
		if (entry.id === fixture.longAddress.id) expected.contact = longAddress.toLowerCase();
		for (const [name, spec] of Object.entries(fields)) {
			assert.equal(row[spec.column], expected[name], edition + ' ' + entry.id + ' ' + spec.column);
		}
	}
	for (const entry of fixture.legacy) {
		const values = Object.entries(entry.raw);
		const physical = values.map(([name]) => fields[name].column);
		const placeholders = values.map(() => '?').join(', ');
		await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ' + placeholders + ')', [
			schema, table, physical, entry.id, ...values.map(([, value]) => value),
		]);
	}
	const implicit = fixture.legacy.find(entry => !Object.hasOwn(entry.raw, 'seeded'));
	const [[defaultRow]] = await admin.query('SELECT seeded_email FROM ??.?? WHERE id=?', [schema, table, implicit.id]);
	assert.equal(defaultRow.seeded_email, fixture.defaults.seeded, edition + ' literal SQL default');
}

await withModelFieldDatabase('email', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectEmail(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions shared email model fields on ' + version + '.');
});
