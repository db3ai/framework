import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'ulid', goTest: 'TestInteroperableULIDFields', caseId: 'data.ulid-fields.v1',
});
const editions = ['typescript', 'go', 'rust'];
const key = 'CHAR(26) CHARACTER SET ascii COLLATE ascii_bin';
const generated = new RegExp(fixture.generatedPattern);

/** Creates the same case-sensitive storage and database-owned defaults for each writer. */
async function provisionTables(admin, schema) {
	for (const edition of editions) {
		await admin.query(`CREATE TABLE ??.?? (
			id ${key} PRIMARY KEY, marker VARCHAR(64) NOT NULL UNIQUE, review_ref ${key}, external_ref ${key}
		)`, [schema, 'db3_ulid_notes_' + edition]);
		await admin.query(`CREATE TABLE ??.?? (
			id ${key} PRIMARY KEY DEFAULT ?, marker VARCHAR(64) NOT NULL UNIQUE, review_token ${key} NOT NULL DEFAULT ?
		)`, [schema, 'db3_ulid_receipts_' + edition, fixture.database.key, fixture.database.token]);
	}
}

/** Checks the stored bytes and imports one older lowercase key into every table. */
async function verifyWrites(admin, schema) {
	for (const edition of editions) {
		const notes = 'db3_ulid_notes_' + edition;
		const [written] = await admin.query('SELECT * FROM ??.??', [schema, notes]);
		assert.equal(written.length, 1, edition);
		assert.match(written[0].id, generated, edition);
		assert.equal(written[0].marker, 'application', edition);
		assert.equal(written[0].review_ref, fixture.application.key, edition);
		assert.equal(written[0].external_ref, fixture.application.external, edition);

		const [receipts] = await admin.query('SELECT * FROM ??.?? ORDER BY marker', [schema, 'db3_ulid_receipts_' + edition]);
		assert.deepEqual(receipts, [
			{ id: fixture.database.key, marker: 'delivered', review_token: fixture.database.token },
			{ id: fixture.database.explicit, marker: 'retry', review_token: fixture.database.token },
		], edition);

		await admin.query('INSERT INTO ??.?? (id, marker, review_ref, external_ref) VALUES (?, ?, ?, ?)', [
			schema, notes, fixture.legacy.key, 'legacy', fixture.legacy.reference, fixture.legacy.external,
		]);
	}
}

await withModelFieldDatabase('ulid', async ({ admin, schema, databaseURL, version }) => {
	await provisionTables(admin, schema);
	runPhase('write', databaseURL);
	await verifyWrites(admin, schema);
	runPhase('read', databaseURL);
	console.log('All three editions shared application and database ULID model fields on ' + version + '.');
});
