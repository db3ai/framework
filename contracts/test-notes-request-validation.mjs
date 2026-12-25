import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
const pagingCase = rest.length === 1 && rest[0] === '--paging';
assert.ok(go && rust && (rest.length === 0 || pagingCase),
	'Use test-notes-request-validation.mjs GO_CHECKOUT RUST_CHECKOUT [--paging]');
const caseId = pagingCase ? 'data.notes-query-pages.v1' : 'requests.input-validation.v1';

const webRoles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};
const errors = { message: 'Check the supplied fields and their length limits.' };
const notesPath = '/api/notes';
const paging = JSON.parse(await readFile(new URL('fixtures/notes-page-v1.json', import.meta.url), 'utf8'));
const noteTables = { TypeScript: 'notes', Go: 'db3_go_notes', Rust: 'demo_notes' };
assert.equal(paging.version, 1);

/** Keeps full record comparisons readable even for maximum-length test content. */
function snapshot(note) {
	const { body, ...fields } = note;
	return { ...fields, bodyDigest: createHash('sha256').update(body).digest('hex') };
}

/** Compares the write response with the UTC instants persisted by MariaDB. */
async function verifySavedTimestamps(admin, schema, table, note) {
	const [rows] = await admin.query(`SELECT DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
		DATE_FORMAT(updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS updatedAt FROM ??.?? WHERE id = ?`, [schema, table, note.id]);
	assert.equal(rows.length, 1);
	for (const field of ['createdAt', 'updatedAt']) {
		const timestamp = rows[0][field];
		assert.match(timestamp ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}000Z$/);
		assert.equal(note[field], `${timestamp.slice(0, -4)}Z`, `${field} matches the database precision`);
	}
}

/** Verifies that malformed Notes writes leave the owner's persisted records intact. */
async function exercise({ admin, edition, root, schema, env }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const data = resolve(root, schema);
	const files = resolve(data, 'files');
	const stop = await start({ ...edition, ...webRoles[edition.name], env: {
		...env, APP_ORIGIN: origin, PORT: String(port), HOST: '127.0.0.1', DB3_DEMO_PORT: String(port),
		TZ: 'America/Los_Angeles',
		STORAGE_PATH: files, DB3_NOTES_FILES: files, DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_DEMO_DATA_ROOT: data, DB3_DEMO_AI_MODE: 'simulated', DB3_NOTES_HTTP_ERROR_BOUNDARY: '1',
	} });
	try {
		/** Creates a real Notes session on a synthetic account. */
		const register = async name => (await request(origin, '/api/register', 201, {
			method: 'POST', body: { name, email: name + '@example.test', password: 'Validation fixture password 1!' },
		})).cookie;
		const owner = await register('validation-owner');
		const other = await register('validation-viewer');
		/** Writes one request as the Notes owner through the public API. */
		const create = (body, status) => request(origin, notesPath, status, { method: 'POST', cookie: owner, body });

		await request(origin, notesPath, 401, { method: 'POST', body: { title: 'Private', body: 'A note' } });
		for (const body of [
			{}, { title: 'Missing body' }, [], null,
			{ title: 12, body: 'Private input' }, { title: 'Title', body: false },
			{ title: 'Title', body: null }, { title: ' ', body: 'Private input' },
			{ title: 'Title', body: 'Private input', owner: 'untrusted-owner' },
			{ Title: 'Wrong case', body: 'Private input' },
			{ title: '😀'.repeat(61), body: 'Private input' }, { title: 'Title', body: 'a'.repeat(20_001) },
		]) {
			assert.deepEqual((await create(body, 400)).data, errors);
		}
		assert.deepEqual((await request(origin, notesPath, 200, { cookie: owner })).data, { notes: [] });

		const title = '😀'.repeat(60);
		const body = '日'.repeat(20_000);
		const { data: { note } } = await create({ title, body }, 201);
		assert.equal(note.title, title);
		assert.ok(note.body === body, edition.name + ' altered the maximum-length note body');
		const path = notesPath + '/' + note.id;
		const saved = snapshot((await request(origin, path, 200, { cookie: owner })).data.note);
		assert.deepEqual(snapshot(note), saved, `${edition.name} create response matches the saved note`);
		const table = noteTables[edition.name];
		await admin.query("SET time_zone = '+00:00'");
		const [columns] = await admin.query(`SELECT DATETIME_PRECISION AS fractionalDigits FROM information_schema.COLUMNS
			WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN ('created_at', 'updated_at')`, [schema, table]);
		assert.deepEqual(columns.map(column => Number(column.fractionalDigits)), [3, 3]);
		await verifySavedTimestamps(admin, schema, table, note);

		await request(origin, path, 404, { method: 'PATCH', cookie: other, body: { title: 'Other account' } });
		for (const patch of [
			{}, { title: null }, { body: 7 }, { body: '\t\n' },
			{ title: 'x'.repeat(121) }, { title: 'Do not commit', owner: 'untrusted-owner' },
		]) {
			const rejected = await request(origin, path, 400, { method: 'PATCH', cookie: owner, body: patch });
			assert.deepEqual(rejected.data, errors);
		}
		assert.deepEqual(snapshot((await request(origin, path, 200, { cookie: owner })).data.note), saved);
		const patched = await request(origin, path, 200, { method: 'PATCH', cookie: owner, body: { title: '  Valid update  ' } });
		assert.equal(patched.data.note.title, 'Valid update');
		assert.ok(patched.data.note.body === body, edition.name + ' overwrote an omitted field');
		assert.equal(patched.data.note.owner, saved.owner);
		await request(origin, path, 404, { cookie: other });
		const listing = await request(origin, notesPath, 200, { cookie: owner });
		const updated = snapshot((await request(origin, path, 200, { cookie: owner })).data.note);
		assert.deepEqual(snapshot(patched.data.note), updated, `${edition.name} patch response matches the saved note`);
		assert.equal(updated.createdAt, saved.createdAt);
		await verifySavedTimestamps(admin, schema, table, patched.data.note);
		assert.deepEqual(listing.data.notes.map(snapshot), [updated]);
		console.log(edition.name + ' Notes verified persisted millisecond timestamps in create, patch and read responses.');
		await verifyNotePages({ admin, edition, schema, origin, owner, other, existing: note.id });
		console.log(edition.name + ' Notes verified strict create and patch, Unicode limits and unchanged data after rejected writes.');
	} finally {
		await stop();
	}
}

/** Lists a fixed chronological window with stable ties, totals and independent owner scope. */
async function verifyNotePages({ admin, edition, schema, origin, owner, other, existing }) {
	const ids = {};
	const setCreatedAt = (id, date) => admin.query('UPDATE ??.?? SET created_at=? WHERE id=?', [schema, noteTables[edition.name], date, id]);
	await setCreatedAt(existing, paging.existingCreatedAt);
	for (const row of paging.rows) {
		const { data: { note } } = await request(origin, notesPath, 201, {
			method: 'POST', cookie: row.key === 'foreign' ? other : owner, body: { title: row.title, body: 'Inventory fixture.' },
		});
		ids[row.key] = note.id;
		await setCreatedAt(note.id, row.createdAt);
	}

	/** Reads a page from the same authenticated endpoint used by the ordinary Notes client. */
	async function list(filters = {}, cookie = owner) {
		const params = new URLSearchParams(filters);
		const { data } = await request(origin, params.size ? notesPath + '?' + params : notesPath, 200, { cookie });
		return { ids: data.notes.map(note => note.id), total: data.total };
	}

	const ties = [ids.tieA, ids.tieB].sort().reverse();
	assert.deepEqual(await list(), { ids: [existing, ids.end, ...ties, ids.start, ids.old], total: undefined });
	assert.deepEqual(await list({ ...paging.bounds, limit: 2 }), { ids: ties, total: 3 });
	assert.deepEqual(await list({ ...paging.bounds, limit: 1, offset: 2 }), { ids: [ids.start], total: 3 });
	assert.deepEqual(await list({ ...paging.bounds, offset: 1 }), { ids: [ties[1], ids.start], total: 3 });
	assert.deepEqual(await list({ ...paging.bounds, offset: Number.MAX_SAFE_INTEGER }), { ids: [], total: 3 });
	assert.deepEqual(await list({ ...paging.bounds, limit: 0 }), { ids: [], total: 3 });
	assert.deepEqual(await list(paging.bounds, other), { ids: [ids.foreign], total: 1 });
	assert.deepEqual(await list({ from: paging.bounds.from, before: paging.bounds.from }), { ids: [], total: 0 });

	await request(origin, notesPath + '?limit=1', 401);
	for (const query of paging.invalid) {
		const rejected = await request(origin, notesPath + '?' + query, 400, { cookie: owner });
		assert.deepEqual(rejected.data, { message: 'Check the Notes list filters.' });
	}
	console.log(edition.name + ' Notes verified scoped date filters, stable paging and unpaged totals.');
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase(caseId, context.edition.name,
	() => exercise(context)));
