import assert from 'node:assert/strict';
import { modelFieldSuite, withModelFieldDatabase } from './model-field-database.mjs';

const { fixture, runPhase } = await modelFieldSuite({
	name: 'timestamp', goTest: 'TestInteroperableTimestampFields', caseId: 'data.timestamp-legacy.v1',
});
const editions = ['typescript', 'go', 'rust'];
const types = {
	published_at: 'timestamp(3)', whole_at: 'timestamp', fine_at: 'timestamp(6)', legacy_at: 'timestamp',
	literal_at: 'timestamp(3)', factory_at: 'timestamp(3)', created_at: 'timestamp(3)',
	updated_at: 'timestamp(3)', touched_at: 'timestamp(3)',
};

/** Formats a stored UTC calendar value for comparison with the shared API value. */
function databaseIso(value) {
	return value == null ? null : new Date(value.replace(' ', 'T') + 'Z').toISOString();
}

/** Checks the migrated physical schema and imports rows from the older DATETIME layout. */
async function verifyWritesAndImport(admin, schema, edition) {
	const table = 'db3_timestamp_review_' + edition;
	const [columns] = await admin.query('SHOW COLUMNS FROM ??.??', [schema, table]);
	for (const [column, type] of Object.entries(types)) {
		assert.equal(columns.find(item => item.Field === column)?.Type, type, edition + ' ' + column);
	}
	const [rows] = await admin.query(`SELECT marker, CAST(published_at AS CHAR) AS published,
		CAST(whole_at AS CHAR) AS whole, CAST(fine_at AS CHAR) AS fine, CAST(literal_at AS CHAR) AS literal,
		CAST(factory_at AS CHAR) AS factory FROM ??.??`, [schema, table]);
	assert.equal(rows.length, fixture.cases.length, edition);
	for (const entry of fixture.cases) {
		const row = rows.find(item => item.marker === entry.marker);
		assert.ok(row, edition + ' missing ' + entry.marker);
		assert.equal(databaseIso(row.published), entry.utc);
		assert.equal(databaseIso(row.whole), entry.whole);
		assert.equal(row.fine, entry.utc.replace('T', ' ').replace('Z', '000'), edition + ' SQL microseconds');
		assert.equal(databaseIso(row.literal), entry.marker === 'calendar' ? null : fixture.defaults.literal);
		assert.equal(databaseIso(row.factory), fixture.defaults.factory);
	}

	await admin.query('ALTER TABLE ??.?? MODIFY legacy_at DATETIME(3) NULL', [schema, table]);
	const legacy = fixture.legacy;
	await admin.query(`INSERT INTO ??.??
		(id, marker, published_at, legacy_at, created_at, touched_at)
		VALUES (?, 'imported', ?, ?, ?, ?)`, [schema, table, legacy.id, legacy.sql, legacy.sql, legacy.sql, legacy.sql]);
	const [[stored]] = await admin.query('SELECT CAST(literal_at AS CHAR) AS literal, factory_at FROM ??.?? WHERE id=?',
		[schema, table, legacy.id]);
	assert.equal(databaseIso(stored.literal), fixture.defaults.literal, edition + ' literal SQL default');
	assert.equal(stored.factory_at, null, edition + ' factory applies only inside the application');
}

await withModelFieldDatabase('timestamp', async ({ admin, schema, databaseURL, version }) => {
	await admin.query("SET time_zone = '+00:00'");
	runPhase('write', databaseURL);
	for (const edition of editions) await verifyWritesAndImport(admin, schema, edition);
	runPhase('read', databaseURL);
	console.log('All three editions shared UTC timestamp fields on ' + version + '.');
});
