import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'choice', goTest: 'TestInteroperableChoiceFields', caseId: 'data.choice-fields.v1',
});

/** Checks the physical VARCHAR schema, saved tokens and published Cloud field choices. */
async function inspectTable(admin, schema, edition) {
	const table = `db3_choice_review_${edition}`;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	for (const [name, length, nullable] of [['review_stage', 24, 'YES'], ['launch_mode', 16, 'NO'], ['channel', 16, 'YES'], ['format', 24, 'YES'], ['delivery', 16, 'YES']]) {
		const column = columns.find(column => column.Field === name);
		assert.equal(column?.Type, `varchar(${length})`);
		assert.equal(column.Null, nullable);
	}
	const [indexes] = await admin.query('SHOW INDEX FROM ??.??', [schema, table]);
	assert.ok(indexes.some(index => index.Column_name === 'review_stage' && index.Non_unique === 1));
	const [[settings]] = await admin.query('SELECT owner, definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	assert.equal(settings.owner, 'code');
	assert.deepEqual(JSON.parse(settings.definition).fields.review_stage,
		{ label: 'Review stage', type: 'choice', choices: fixture.stages });

	const physicalColumns = ['review_stage', 'launch_mode', 'channel', 'format', 'delivery'];
	const logicalFields = ['stage', 'mode', 'channel', 'format', 'delivery'];
	await admin.query('INSERT INTO ??.?? (id,launch_mode) VALUES (?,?)', [schema, table, fixture.sqlDefaults.id, fixture.sqlDefaults.stored.mode]);
	for (const entry of [fixture.legacy, fixture.legacyNull]) {
		await admin.query('INSERT INTO ??.?? (id,??) VALUES (?, ?, ?, ?, ?, ?)',
			[schema, table, physicalColumns, entry.id, ...logicalFields.map(field => entry.stored[field])]);
	}
	for (const entry of [...fixture.cases, fixture.legacy, fixture.sqlDefaults, fixture.legacyNull]) {
		const [[row]] = await admin.query('SELECT ?? FROM ??.?? WHERE id=?', [physicalColumns, schema, table, entry.id]);
		assert.ok(row, `${edition} ${entry.id} is missing`);
		assert.deepEqual(Object.values(row), logicalFields.map(field => entry.stored[field]), `${edition} ${entry.id}`);
	}
}

await withModelFieldDatabase('choice', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectTable(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log(`All three editions shared choice fields, validation and Cloud metadata on ${version}.`);
});
