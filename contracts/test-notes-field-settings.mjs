import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [cloudCheckout, goCheckout, rustCheckout, ...options] = process.argv.slice(2);
assert.ok(cloudCheckout && goCheckout && rustCheckout && !options.length,
	'Usage: node --import tsx contracts/test-notes-field-settings.mjs CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/field-settings-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { createDatabaseOps } = await import(pathToFileURL(resolve(cloudCheckout, 'apps/deployments/server/database.mjs')));
const title = 'Notes workflow field settings';
const exportTable = 'local_exports';
const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.', table: 'notes' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at', table: 'db3_go_notes' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at', table: 'demo_notes' },
};

/** Reads the published note exactly as Cloud sees it and compares the common fields by physical name. */
async function assertNoteSettings(perform, table) {
	const { tables } = await perform({ op: 'tables' });
	assert.ok(!tables.some(entry => entry.name === 'db3_tables'), 'Cloud hides its metadata table.');
	const notes = tables.find(entry => entry.name === table);
	assert.equal(notes?.owner, 'code');
	assert.deepEqual(notes.fields.display, fixture.notes.display);
	for (const [column, expected] of Object.entries(fixture.notes.fields)) {
		assert.deepEqual(notes.fields.fields[column], expected, column);
	}
	return tables;
}

/** Runs normal migrations and a signed-in Notes write, then checks Cloud's metadata operations. */
async function exercise({ edition, env: databaseEnv, root, schema }) {
	const { table, ...web } = webRoles[edition.name];
	const directory = resolve(root, schema);
	const files = resolve(directory, 'files');
	const origin = 'http://127.0.0.1:' + await availablePort();
	const port = new URL(origin).port;
	const env = {
		...databaseEnv, NODE_ENV: 'development', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: port,
		DB3_DEMO_DATA_ROOT: directory, DB3_DEMO_PORT: port, DB3_NOTES_FILES: files, STORAGE_PATH: files,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), APPS_MANAGE_ONLINE: '',
		APP_ADMIN_USER_ID: '', APP_ADMIN_EMAIL: '', GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_IDS: '',
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '',
		DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_MACHINE_GRANT_FILE: '',
	};
	/** Invokes the edition's normal committed migration command for this fixture. */
	const migrate = () => prepare(edition.name + ' Notes migration', edition.command,
		[...edition.prefix, edition.migrate], edition.cwd, env);
	const connection = await createConnection({ uri: env.DATABASE_URL, rowsAsArray: true, connectTimeout: 5_000 });
	let stop;
	try {
		const { perform } = createDatabaseOps(async statements => {
			const results = [];
			for (const statement of statements) {
				const [rows] = await connection.query(statement);
				results.push(Array.isArray(rows) ? rows : []);
			}
			return results;
		});
		migrate();
		await assertNoteSettings(perform, table);

		stop = await start({ ...edition, ...web, env });
		const account = await request(origin, '/api/register', 201, {
			method: 'POST', body: { name: 'Notes author', email: 'author@example.test', password: 'Field settings fixture password 7!' },
		});
		const { data: { note } } = await request(origin, '/api/notes', 201, {
			method: 'POST', cookie: account.cookie, body: { title, body: 'An app-owned row linked by Cloud.' },
		});
		assert.equal(note.title, title);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		await connection.query('CREATE TABLE local_exports (id CHAR(26) PRIMARY KEY, source_note CHAR(26), export_name VARCHAR(120))');
		const uiDefinition = {
			display: ['export_name'],
			fields: { export_name: { label: 'Export name' }, source_note: { type: 'link', link: { table } } },
		};
		const { table: portalTable } = await perform({ op: 'fields', table: exportTable, definition: uiDefinition });
		assert.equal(portalTable.owner, 'ui');
		assert.deepEqual(portalTable.fields, uiDefinition);
		const editNote = { op: 'fields', table, definition: { display: ['id'], fields: { title: { label: 'Portal title' } } } };
		await assert.rejects(perform(editNote), { status: 409 });
		assert.deepEqual(await perform({ op: 'options', table: exportTable, column: 'source_note', q: title }), {
			table, options: [{ value: note.id, label: title }], more: false,
		});

		// Represent an existing deployment whose metadata was last edited in Cloud before this release.
		await connection.execute('DELETE FROM db3_tables WHERE name=?', [table]);
		const { table: oldNote } = await perform(editNote);
		assert.equal(oldNote.owner, 'ui');
		assert.equal(oldNote.fields.fields.title.label, 'Portal title');
		migrate();
		const tables = await assertNoteSettings(perform, table);
		const reports = tables.find(entry => entry.name === exportTable);
		assert.equal(reports.owner, 'ui');
		assert.deepEqual(reports.fields, uiDefinition);
		assert.deepEqual(await perform({ op: 'options', table: exportTable, column: 'source_note', row: note.id }), {
			table, options: [{ value: note.id, label: title }], more: false,
		});
		console.log(edition.name + ' passed Cloud field settings, linked-note labels and migration refresh.');
	} finally {
		try { await stop?.(); } finally { await connection.end(); }
	}
}

await withNotesDatabase(goCheckout, rustCheckout, context => verifyCompatibilityCase('data.notes-cloud-field-settings.v1',
	context.edition.name, () => exercise(context)), { migrate: false });
