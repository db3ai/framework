import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'link', goTest: 'TestInteroperableLinkFields', caseId: 'data.link-fields.v1',
});

/** Verifies the created constraints and their actual effects on each author's rows. */
async function exerciseConstraints(admin, schema, edition) {
	const notes = 'db3_link_notes_' + edition;
	const reviewers = 'db3_link_reviewers_' + edition;
	const [links] = await admin.query(`
		SELECT k.COLUMN_NAME AS localColumn, k.REFERENCED_COLUMN_NAME AS targetColumn,
			k.REFERENCED_TABLE_NAME AS targetTable, rules.DELETE_RULE AS deleteRule, rules.UPDATE_RULE AS updateRule
		FROM information_schema.KEY_COLUMN_USAGE AS k
		JOIN information_schema.REFERENTIAL_CONSTRAINTS AS rules ON
			rules.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND rules.CONSTRAINT_NAME = k.CONSTRAINT_NAME
			AND rules.TABLE_NAME = k.TABLE_NAME
		WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
		ORDER BY k.COLUMN_NAME
	`, [schema, notes]);
	assert.deepEqual(links, [
		{ localColumn: 'backup_ref', targetColumn: 'member_key', targetTable: reviewers, deleteRule: 'SET NULL', updateRule: 'CASCADE' },
		{ localColumn: 'reviewer_ref', targetColumn: 'member_key', targetTable: reviewers, deleteRule: 'RESTRICT', updateRule: 'CASCADE' },
	], edition);
	const [[settings]] = await admin.query('SELECT definition FROM ??.db3_tables WHERE name=?', [schema, notes]);
	const published = JSON.parse(settings.definition).fields;
	assert.deepEqual(published.reviewer_ref, { type: 'link', link: { table: reviewers }, label: 'Reviewer' }, edition);
	assert.deepEqual(published.backup_ref, { type: 'link', link: { table: reviewers }, label: 'Backup reviewer' }, edition);

	const [initial] = await admin.query('SELECT id, reviewer_ref, backup_ref FROM ??.?? ORDER BY id', [schema, notes]);
	assert.deepEqual(initial, [
		{ id: fixture.note.id, reviewer_ref: fixture.primary.id, backup_ref: fixture.backup.id },
		{ id: fixture.other.id, reviewer_ref: fixture.primary.id, backup_ref: null },
	], edition);

	const [updated] = await admin.query('UPDATE ??.?? SET member_key=? WHERE member_key=?',
		[schema, reviewers, fixture.movedId, fixture.primary.id]);
	assert.equal(updated.affectedRows, 1, edition);
	await assert.rejects(
		admin.query('DELETE FROM ??.?? WHERE member_key=?', [schema, reviewers, fixture.movedId]),
		{ code: 'ER_ROW_IS_REFERENCED_2' },
	);
	const [deleted] = await admin.query('DELETE FROM ??.?? WHERE member_key=?', [schema, reviewers, fixture.backup.id]);
	assert.equal(deleted.affectedRows, 1, edition);
	const [final] = await admin.query('SELECT reviewer_ref, backup_ref FROM ??.?? ORDER BY id', [schema, notes]);
	assert.deepEqual(final, [
		{ reviewer_ref: fixture.movedId, backup_ref: null },
		{ reviewer_ref: fixture.movedId, backup_ref: null },
	], edition);
}

await withModelFieldDatabase('link', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) {
		await exerciseConstraints(admin, schema, edition);
	}
	runPhase('read', databaseURL);
	console.log('All three editions passed relationship input, schema actions and reciprocal reads on ' + version + '.');
});
