import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Use test-notes-migration-baseline.mjs GO_CHECKOUT RUST_CHECKOUT');

const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', table: 'notes', ledger: 'knex_migrations' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', table: 'db3_go_notes', ledger: 'db3_go_migrations', owner: 'apps/notes' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', table: 'demo_notes', ledger: 'db3_app_migrations', owner: 'demo' },
};

/** Erases only this test's ledger and release metadata to model an imported schema. */
async function importExistingSchema(admin, schema, role) {
	if (role.owner) {
		await admin.query('DELETE FROM ??.?? WHERE owner=?', [schema, role.ledger, role.owner]);
	} else {
		await admin.query('DELETE FROM ??.??', [schema, role.ledger]);
	}
	if (role.owner === 'demo') {
		await admin.query('DELETE FROM ??.db3_app_schema_releases WHERE owner=?', [schema, role.owner]);
		await admin.query('DELETE FROM ??.db3_apps WHERE owner=?', [schema, role.owner]);
	}
}

/** Reads migration identities for one scoped app so unrelated owners cannot satisfy the check. */
async function recorded(admin, schema, role) {
	const name = role.owner ? 'migration_id' : 'name';
	const [rows] = role.owner
		? await admin.query('SELECT ?? AS id FROM ??.?? WHERE owner=? ORDER BY ??', [name, schema, role.ledger, role.owner, name])
		: await admin.query('SELECT ?? AS id FROM ??.?? ORDER BY ??', [name, schema, role.ledger, name]);
	return rows.map(row => row.id);
}

/** Exercises fresh install, drift refusal, competing adoption and restored Notes through the public roles. */
async function exercise({ admin, schema, edition, env, invoke, root }) {
	const role = roles[edition.name];
	/** Executes the ordinary migration command with explicit matching-schema adoption. */
	const migrate = () => invoke('db:migrate', '--baseline-if-matching');
	const fresh = await migrate();
	assert.ok(fresh.applied.length > 0 && fresh.applied.every(id => typeof id === 'string'));
	assert.deepEqual(fresh.baselined, []);
	const ledger = await recorded(admin, schema, role);
	assert.ok(ledger.length >= 2, 'The fixture must adopt an entire history.');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const path = resolve(root, schema);
	/** Opens the same data root after the ledger has been imported. */
	const launch = () => start({ ...edition, ...role, env: {
		...env, APP_ORIGIN: origin, PORT: new URL(origin).port, HOST: '127.0.0.1', DB3_DEMO_PORT: new URL(origin).port,
		DB3_DEMO_DATA_ROOT: path, DB3_NOTES_FILES: resolve(path, 'files'), STORAGE_PATH: resolve(path, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', DB3_NOTES_CACHE_STORE: 'memory', PLATFORM_QUERY_MONITOR: 'off', QUEUE_WORKER: 'false',
	} });
	let stop;
	try {
		stop = await launch();
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST',
			body: { name: 'Baseline owner', email: 'baseline-owner@example.test', password: 'Imported Notes fixture password 1!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title: 'Existing note', body: 'The legacy row must keep its original contents.' },
		});
		assert.equal((await stop()).code, 0);
		stop = undefined;

		await importExistingSchema(admin, schema, role);
		await admin.query('ALTER TABLE ??.?? RENAME COLUMN title TO imported_title', [schema, role.table]);
		try {
			await assert.rejects(migrate(), /does not match the migration baseline/i);
			assert.deepEqual(await recorded(admin, schema, role), []);
			const [[row]] = await admin.query('SELECT imported_title FROM ??.?? WHERE id=?', [schema, role.table, note.id]);
			assert.equal(row.imported_title, note.title);
		} finally {
			await admin.query('ALTER TABLE ??.?? RENAME COLUMN imported_title TO title', [schema, role.table]);
		}

		const concurrent = await Promise.allSettled([migrate(), migrate()]);
		const adopted = [];
		for (const result of concurrent) {
			if (result.status === 'rejected') {
				assert.match(String(result.reason.stderr ?? result.reason), /lock|ledger changed/i);
				continue;
			}
			assert.deepEqual(result.value.applied, []);
			if (result.value.baselined.length) adopted.push(result.value.baselined);
		}
		assert.deepEqual(adopted, [ledger]);
		assert.deepEqual(await recorded(admin, schema, role), ledger);
		const retry = await migrate();
		assert.deepEqual(retry.applied, []);
		assert.deepEqual(retry.baselined, []);

		stop = await launch();
		const { data: { note: saved } } = await request(origin, '/api/notes/' + note.id, 200, { cookie });
		assert.equal(saved.id, note.id);
		assert.equal(saved.title, note.title);
		assert.equal(saved.body, note.body);
		console.log(edition.name + ' Notes verified fresh migration, drift refusal, one adoption receipt and recovery of the existing note.');
	} finally {
		await stop?.();
	}
}

const failures = [];
await withNotesDatabase(go, rust, async input => {
	try {
		await verifyCompatibilityCase('data.notes-schema-adoption.v1', input.edition.name, () => exercise(input));
	} catch (error) {
		failures.push(new Error(input.edition.name + ' migration baseline failed.', { cause: error }));
	}
}, { migrate: false });
if (failures.length) throw new AggregateError(failures, 'Shared Notes migration baseline');
