import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'url', goTest: 'TestInteroperableURLFields', caseId: 'data.url-fields.v1',
});
const fields = {
	target: 'target_url', source: 'source_url', localPreview: 'local_preview_url', archive: 'archive_url',
	shortLink: 'short_url', verbatim: 'verbatim_url', seeded: 'seeded_url', suggested: 'suggested_url',
	favicon: 'favicon_url',
};
const columns = Object.values(fields);

/** Verifies physical URL columns and published settings, then imports older rows. */
async function inspectURLs(admin, schema, edition) {
	const table = 'db3_url_review_' + edition;
	const [info] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	const published = JSON.parse(settings.definition).fields;
	for (const [field, column] of Object.entries(fields)) {
		const metadata = info.find(entry => entry.Field === column);
		assert.equal(metadata?.Type, 'longtext', edition + ' ' + column);
		assert.equal(metadata?.Null, field === 'target' ? 'NO' : 'YES');
		assert.ok(metadata.Default === null || metadata.Default === 'NULL', edition + ' ' + column + ' SQL default');
		assert.equal(published[column].type, 'url');
	}
	assert.equal(published.target_url.label, 'Review target');
	for (const entry of fixture.cases) {
		const [[row]] = await admin.query('SELECT ?? FROM ??.?? WHERE id=?', [columns, schema, table, entry.id]);
		const expected = { ...fixture.savedDefaults, ...entry.output, ...entry.stored };
		for (const [field, column] of Object.entries(fields)) {
			assert.equal(row[column], expected[field], edition + ' ' + entry.id + ' ' + column);
		}
	}
	for (const entry of fixture.legacy) {
		const raw = { ...fixture.savedDefaults, ...entry.raw };
		const placeholders = columns.map(() => '?').join(', ');
		await admin.query('INSERT INTO ??.?? (id, ??) VALUES (?, ' + placeholders + ')', [
			schema, table, columns, entry.id, ...Object.keys(fields).map(field => raw[field]),
		]);
	}
}

await withModelFieldDatabase('url', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectURLs(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions shared URL fields on ' + version + '.');
});
