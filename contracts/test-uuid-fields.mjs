import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'uuid', goTest: 'TestInteroperableUUIDFields', caseId: 'data.uuid-fields.v1',
});
const generated = new RegExp(fixture.generatedPattern);

/** Checks the actual stored identities, physical columns and relation adopted by each edition. */
async function inspectWorkspaceRuns(admin, schema, edition) {
	const workspace = `db3_uuid_workspaces_${edition}`;
	const runs = `db3_uuid_runs_${edition}`;
	const [[workspaceKey]] = await admin.query('SHOW COLUMNS FROM ??.?? WHERE Field=?', [schema, workspace, 'workspace_key']);
	assert.equal(workspaceKey.Type, 'char(36)');
	assert.equal(workspaceKey.Key, 'PRI');
	assert.equal(workspaceKey.Extra, '');
	assert.equal(workspaceKey.Default, null);
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, runs]);
	for (const [name, type, required] of [
		['id', 'char(36)', true], ['source_workspace_key', 'char(36)', true], ['workspace_ref', 'char(36)', true],
		['external_id', 'char(40)', false], ['strict_id', 'char(40)', false], ['correlation_id', 'char(36)', false], ['session_id', 'char(36)', false],
	]) {
		const column = columns.find(column => column.Field === name);
		assert.equal(column?.Type, type, `${edition} ${name}`);
		assert.equal(column.Null, required ? 'NO' : 'YES');
		assert.equal(column.Extra, '');
		if (name === 'correlation_id') assert.equal(column.Default?.replace(/^'|'$/g, ''), fixture.defaults.literal);
		if (name === 'session_id' || name === 'id') assert.ok(column.Default === null || column.Default === 'NULL');
	}
	const [[relation]] = await admin.query(`SELECT REFERENCED_TABLE_NAME AS target, REFERENCED_COLUMN_NAME AS target_key
		FROM information_schema.KEY_COLUMN_USAGE
		WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME='workspace_ref' AND REFERENCED_TABLE_NAME IS NOT NULL`, [schema, runs]);
	assert.deepEqual(relation, { target: workspace, target_key: 'workspace_key' });
	const [[first]] = await admin.query('SELECT workspace_key FROM ??.?? WHERE name=?', [schema, workspace, fixture.workspace.renamed]);
	const [[imported]] = await admin.query('SELECT workspace_key FROM ??.?? WHERE name=?', [schema, workspace, fixture.workspace.importedName]);
	assert.match(first.workspace_key, generated);
	assert.equal(imported.workspace_key, fixture.workspace.importedId);
	const [[run]] = await admin.query('SELECT * FROM ??.?? WHERE name=?', [schema, runs, fixture.run.name]);
	assert.match(run.id, generated);
	assert.notEqual(run.id, first.workspace_key);
	assert.equal(run.workspace_ref, first.workspace_key);
	assert.equal(run.source_workspace_key, imported.workspace_key);
	assert.equal(run.external_id, fixture.run.externalId);
	assert.equal(run.strict_id, null);
	assert.equal(run.correlation_id, fixture.defaults.literal);
	assert.equal(run.session_id, fixture.defaults.factory);
	await admin.query(`INSERT INTO ??.?? (id, name, source_workspace_key, workspace_ref, external_id, strict_id, correlation_id, session_id)
		VALUES (?, ?, ?, ?, ?, ?, '', NULL)`, [schema, runs, fixture.legacy.id, fixture.legacy.name,
		imported.workspace_key, imported.workspace_key, fixture.legacy.externalId, fixture.legacy.strictId]);
}

await withModelFieldDatabase('uuid', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectWorkspaceRuns(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log(`All three editions shared textual UUID keys, foreign keys and legacy lookups on ${version}.`);
});
