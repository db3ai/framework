import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'password', goTest: 'TestInteroperablePasswordFields', caseId: 'auth.password-model-fields.v1',
});

/** Checks the physical credential fields without reporting their stored values. */
async function inspectStorage(admin, schema, edition) {
	const table = 'db3_password_reviews_' + edition;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	const secret = columns.find(column => column.Field === 'review_hash');
	const backup = columns.find(column => column.Field === 'backup_hash');
	assert.equal(secret?.Type, 'varchar(' + fixture.hashWidth + ')');
	assert.equal(secret?.Null, 'NO');
	assert.equal(backup?.Type, 'varchar(255)');
	assert.equal(backup?.Null, 'YES');
	const [[settings]] = await admin.query('SELECT definition FROM ??.db3_tables WHERE name=?', [schema, table]);
	const published = JSON.parse(settings.definition).fields;
	assert.ok(!Object.hasOwn(published, 'review_hash') && !Object.hasOwn(published, 'backup_hash'), edition);

	const [rows] = await admin.query('SELECT marker, review_hash, backup_hash FROM ??.?? ORDER BY marker', [schema, table]);
	assert.deepEqual(rows.map(row => row.marker), ['rotated', 'used'], edition);
	for (const row of rows) {
		assert.ok(typeof row.review_hash === 'string' && row.review_hash.startsWith('scrypt$1$'), edition + ' review hash');
		assert.ok(![fixture.original, fixture.replacement, fixture.cancelled].includes(row.review_hash), edition);
	}
	assert.equal(rows[0].backup_hash, null, edition);
	assert.ok(typeof rows[1].backup_hash === 'string' && rows[1].backup_hash.startsWith('scrypt$1$'), edition + ' backup hash');
}

await withModelFieldDatabase('password', async ({ admin, schema, databaseURL, version }) => {
	runPhase('write', databaseURL);
	for (const edition of ['typescript', 'go', 'rust']) await inspectStorage(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions verified password fields across writers on ' + version + '.');
});
