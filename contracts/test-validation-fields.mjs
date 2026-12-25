import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'validation', goTest: 'TestInteroperableUpdateValidation', caseId: 'data.projected-validation.v1',
});
const editions = ['typescript', 'go', 'rust'];

/** Installs a pre-existing schema with data accepted by its former model. */
async function seedReviews(admin, schema, edition) {
	const table = 'db3_validation_reviews_' + edition;
	await admin.query(`CREATE TABLE ??.?? (
		id CHAR(26) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
		marker VARCHAR(64) NOT NULL, title VARCHAR(64) NOT NULL,
		review_score INT NULL, contact VARCHAR(64) NULL,
		note_ref CHAR(26) CHARACTER SET ascii COLLATE ascii_bin NULL, updated_at DATETIME(3) NULL
	)`, [schema, table]);
	await admin.query(`INSERT INTO ??.?? (id, marker, title, review_score, contact, note_ref, updated_at)
		VALUES (?, 'legacy', ?, ?, ?, ?, ?), (?, 'missing', ?, NULL, ?, NULL, ?)`, [
		schema, table, fixture.legacy.id, fixture.legacy.title, fixture.legacy.score, fixture.legacy.contact,
		fixture.legacy.reference, fixture.legacy.sqlTime, fixture.nullable.id, fixture.nullable.title,
		fixture.nullable.contact, fixture.legacy.sqlTime,
	]);
}

/** Verifies repaired columns and an untouched SQL NULL independently of model hydration. */
async function inspectReviews(admin, schema, edition) {
	const [rows] = await admin.query('SELECT id, marker, title, review_score, contact, note_ref FROM ??.?? ORDER BY id', [
		schema, 'db3_validation_reviews_' + edition,
	]);
	assert.deepEqual(rows, [
		{ id: fixture.legacy.id, marker: 'reviewed', title: fixture.repair.title, review_score: fixture.repair.score, contact: fixture.repair.contact, note_ref: fixture.legacy.reference },
		{ id: fixture.nullable.id, marker: 'missing reviewed', title: fixture.nullable.title, review_score: null, contact: fixture.nullable.contact, note_ref: null },
	], edition);
}

await withModelFieldDatabase('validation', async ({ admin, schema, databaseURL, version }) => {
	for (const edition of editions) await seedReviews(admin, schema, edition);
	runPhase('write', databaseURL);
	for (const edition of editions) await inspectReviews(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions validated loaded fields and scoped updates on ' + version + '.');
});
