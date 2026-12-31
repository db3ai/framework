import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, bounded, consoleValue, prepare, request, start, terminal, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { verifyLocalCopyPermissions } from './verify-local-copy-permissions.mjs';

const [go, rust, ...options] = process.argv.slice(2);
const packaged = options.length === 1 && options[0] === '--packaged';
assert.ok(go && rust && (!options.length || packaged), 'Pass the Go and Rust checkouts or use --packaged with generated projects.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-script-console-v1.json', import.meta.url), 'utf8'));
const storage = JSON.parse(await readFile(new URL('fixtures/notes-local-storage-v1.json', import.meta.url), 'utf8'));
const paths = JSON.parse(await readFile(new URL('fixtures/storage-paths-v1.json', import.meta.url), 'utf8'));
const bulk = JSON.parse(await readFile(new URL('fixtures/notes-bulk-patch-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
assert.equal(storage.version, 1);
assert.equal(bulk.version, 1);
if (!packaged) {
	const [goTerminal, rustTerminal] = await Promise.all([
		readFile(resolve(go, 'repl/terminal.mjs')),
		readFile(resolve(rust, 'packages/app/src/cli/script_terminal.mjs')),
	]);
	assert.deepEqual(goTerminal, rustTerminal, 'The native terminal evaluators must share one implementation.');
}
const { owner: account, other: otherAccount } = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const web = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};
const tables = { TypeScript: 'notes', Go: 'db3_go_notes', Rust: 'demo_notes' };

/** Checks a fresh schema and then reads and saves records through the portable console. */
async function exercise({ admin, schema, edition, env, root }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const archives = resolve(root, schema, 'archives');
	const settings = { ...env, PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_PORT: String(port), DB3_DEMO_AI_MODE: 'simulated',
		DB3_DEMO_DATA_ROOT: resolve(root, schema), DB3_NOTES_FILES: resolve(root, schema, 'files'),
		DB3_NOTES_DISK: 'local',
		DB3_STORAGE_DISKS: JSON.stringify({ [storage.disk]: { driver: 'local', root: archives, url: storage.deliveryBase } }),
		...(edition.name === 'Go' ? { DB3_DATABASE_DSN: env.DB3_DATABASE_DSN + '&clientFoundRows=true' } : {}),
		DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '', QUEUE_DRIVER: 'database',
		QUEUE_WORKER: 'false', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', PLATFORM_LOG_DEVTOOLS: '0' };
	await terminal(edition, settings, async evaluate => {
		await evaluate('const {matches, compatible} = await app().db.migrations.check()');
		assert.match(await evaluate('JSON.stringify({matches, compatible})'), /"matches":false,"compatible":false/);
	}, true);
	const [initialTables] = await admin.query('SELECT table_name FROM information_schema.tables WHERE table_schema=?', [schema]);
	assert.deepEqual(initialTables, [], 'Checking schema readiness must leave the fresh database unchanged.');
	prepare(edition.name + ' Notes migration', edition.command, [...edition.prefix, edition.migrate], edition.cwd, settings);
	const stop = await start({ ...edition, ...web[edition.name], env: settings });
	let owner;
	let otherOwner;
	try {
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: account });
		owner = (await request(origin, '/api/me', 200, { cookie })).data.user.id;
		const other = await request(origin, '/api/register', 201, { method: 'POST', body: otherAccount });
		otherOwner = (await request(origin, '/api/me', 200, { cookie: other.cookie })).data.user.id;
	} finally {
		assert.equal((await stop()).code, 0);
	}
	assert.ok(owner && otherOwner && owner !== otherOwner);
	let id;
	let competingNote;
	await terminal(edition, settings, async evaluate => {
		await exerciseLocalStorage(edition, archives, evaluate);
		assert.match(await evaluate('.help'), /\.clear/);
		await evaluate('const base = await Promise.resolve(40)');
		assert.match(await evaluate('base + 2'), new RegExp(`\\b${fixture.answer}\\b`));
		assert.match(await evaluate('JSON.stringify({ registry: models.Note === Note, directory: typeof app().directory })'),
			/"registry":true,"directory":"string"/);
		await evaluate('const {matches, compatible} = await app().db.migrations.check()');
		assert.match(await evaluate('JSON.stringify({matches, compatible})'), /"matches":true,"compatible":true/);
		if (edition.name !== 'TypeScript') assert.match(await evaluate('Array.isArray(await app().call("apps:list"))'), /true/);
		await evaluate('const note = Note.create(' + JSON.stringify({ owner, title: fixture.title, body: fixture.body }) + ')');
		assert.match(await evaluate('await Note.query().count()'), /\b0\b/);
		const saved = await evaluate('await note.save(); JSON.stringify({ id: note.id, title: note.title })');
		id = saved.match(/"id":"([0-9A-HJKMNP-TV-Z]{26})"/)?.[1];
		assert.ok(id, edition.name + ' did not save through the Notes model: ' + saved);
		assert.ok(saved.includes(fixture.title));
		assert.match(await evaluate('note.title = null; await note.save()'), /validation|required|title/i);
		assert.ok((await evaluate('JSON.stringify((await Note.find(note.id)).title)')).includes(fixture.title));
		await evaluate('note.title = ' + JSON.stringify(fixture.updatedTitle) + '; await note.save()');
		assert.ok((await evaluate('JSON.stringify((await Note.query().where("owner", ' + JSON.stringify(owner)
			+ ').orderBy("title", "asc").limit(1).all()).map(row => row.title))')).includes(fixture.updatedTitle));
		assert.match(await evaluate('await Note.query().where("owner", ' + JSON.stringify(owner) + ').count()'), /\b1\b/);
		assert.match(await evaluate('await Note.query().where("missingField", "anything").all()'), /missingField/);
		assert.match(await evaluate('throw new Error("recoverable console evaluation")'), /recoverable console evaluation/);
		assert.match(await evaluate('base + 2'), new RegExp(`\\b${fixture.answer}\\b`));
		await evaluate('.clear');
		assert.match(await evaluate('JSON.stringify([typeof base, models.Note === Note])'), /\["undefined",true\]/);
		competingNote = await exerciseBulkPatch(evaluate, { admin, schema, edition, owner, otherOwner });
	});
	await terminal(edition, settings, async evaluate => {
		assert.ok((await evaluate('JSON.stringify((await Note.find(' + JSON.stringify(id) + ')).title)')).includes(fixture.updatedTitle));
		const result = await bindStorage(edition, evaluate);
		assert.equal(await result('exists', storage.published), true, 'The second console must see the committed artifact.');
		assert.equal(await result('exists', storage.staged), false, 'The staged filename must stay retired.');
	}, true);
	const [rows] = await admin.query('SELECT title,body FROM ??.?? WHERE id=?', [schema, tables[edition.name], id]);
	assert.deepEqual(rows, [{ title: fixture.updatedTitle, body: fixture.body }]);
	await exerciseCompetingPatches(edition, settings, { admin, schema, id: competingNote, owner });
	console.log(edition.name + ' Notes console verified readiness, persistent JavaScript, validated saves and graceful shutdown.');
}

/** Builds a model query using the same logical field filters in each console. */
function noteQuery(filters) {
	return 'Note.query().where(' + JSON.stringify(filters) + ')';
}

/** Creates a fixture record with the owning model and returns its saved identity. */
function createNote(evaluate, owner, title) {
	const input = JSON.stringify({ owner, title, body: bulk.sampleBody });
	return consoleValue(evaluate, 'Note.create(' + input + ').save().then(row => row.id)');
}

/** Checks validation, field conversion, limits, identifiers and owner scope against persisted Notes. */
async function exerciseBulkPatch(evaluate, { admin, schema, edition, owner, otherOwner }) {
	const first = await createNote(evaluate, owner, bulk.pending);
	const second = await createNote(evaluate, owner, bulk.pending);
	const sibling = await createNote(evaluate, otherOwner, bulk.pending);
	const [selected] = [first, second].sort();
	const pending = noteQuery({ owner, title: bulk.pending });
	const live = noteQuery({ owner, title: bulk.published });
	const input = JSON.stringify({ title: ' ' + bulk.published + ' ', unknownField: 'ignored' });
	assert.equal(await consoleValue(evaluate, pending + '.patch(' + input + ')'), 2);
	assert.equal(await consoleValue(evaluate, live + '.count()'), 2);
	assert.equal(await consoleValue(evaluate, pending + '.patch({title:"stale result"})'), 0);

	const invalid = JSON.stringify({ title: bulk.rejectedTitle, body: null });
	assert.equal(await consoleValue(evaluate, live + '.patch(' + invalid + ').then(() => false, () => true)'), true);
	assert.equal(await consoleValue(evaluate, live + '.count()'), 2);
	assert.equal(await consoleValue(evaluate, noteQuery({ id: sibling }) + '.first().then(row => row.title)'), bulk.pending);

	const changed = JSON.stringify({ title: bulk.limitedTitle });
	assert.equal(await consoleValue(evaluate, live + '.limit(0).patch(' + changed + ')'), 0);
	assert.equal(await consoleValue(evaluate, live + '.orderBy("id", "asc").limit(1).patch(' + changed + ')'), 1);
	const selectedQuery = noteQuery({ owner, id: selected });
	assert.equal(await consoleValue(evaluate, selectedQuery + '.first().then(row => row.title)'), bulk.limitedTitle);
	assert.equal(await consoleValue(evaluate, live + '.count()'), 1);

	const table = tables[edition.name];
	await admin.query('UPDATE ??.?? SET updated_at=? WHERE id=?', [schema, table, bulk.previousUpdate, selected]);
	assert.equal(await consoleValue(evaluate, selectedQuery + '.patch({})'), 1);
	const [[touched]] = await admin.query('SELECT updated_at,body FROM ??.?? WHERE id=?', [schema, table, selected]);
	assert.ok(new Date(touched.updated_at) > new Date(bulk.previousUpdate.replace(' ', 'T') + 'Z'));
	assert.equal(touched.body, bulk.sampleBody);
	assert.equal(await consoleValue(evaluate, selectedQuery + '.patch(' + JSON.stringify({ id: bulk.replacementId }) + ')'), 1);
	assert.equal(await consoleValue(evaluate, selectedQuery + '.count()'), 0);
	assert.equal(await consoleValue(evaluate, noteQuery({ owner, id: bulk.replacementId }) + '.first().then(row => row.title)'), bulk.limitedTitle);

	return createNote(evaluate, owner, bulk.competingTitle);
}

/** Releases two independent consoles together and checks the single persisted winner. */
async function exerciseCompetingPatches(edition, settings, { admin, schema, id, owner }) {
	const ready = Promise.withResolvers();
	let participants = 0;
	const results = bulk.workerResults.map(async title => {
		let changed;
		await terminal(edition, settings, async evaluate => {
			if (++participants === bulk.workerResults.length) ready.resolve();
			await bounded(ready.promise, 15_000, 'competing Notes writers');
			const pending = noteQuery({ id, owner, title: bulk.competingTitle });
			changed = await consoleValue(evaluate, pending + '.patch(' + JSON.stringify({ title }) + ')');
		});
		return changed;
	});
	const outcomes = await Promise.allSettled(results);
	const counts = outcomes.map(outcome => {
		if (outcome.status === 'rejected') throw outcome.reason;
		return outcome.value;
	});
	assert.deepEqual(counts.toSorted(), [0, 1]);
	const [[winner]] = await admin.query('SELECT title FROM ??.?? WHERE id=?', [schema, tables[edition.name], id]);
	assert.equal(winner.title, bulk.workerResults[counts.indexOf(1)]);
	console.log(edition.name + ' Notes console verified field-aware bulk updates and a single conditional winner.');
}

/** Adapts supported TypeScript disk methods or the native Notes console method to one set of assertions. */
async function bindStorage(edition, evaluate) {
	if (edition.name === 'TypeScript') {
		await evaluate('const archiveDisk = app().storage.disk(' + JSON.stringify(storage.disk) + ')');
		await evaluate('const archive = { list: async (path, deep) => (await archiveDisk.list(path, {deep}).toArray()).map(item => ({path:item.path,directory:item.isDirectory})), '
			+ 'stat: async path => ({size:await archiveDisk.size(path),contentType:await archiveDisk.mimeType(path),lastModified:await archiveDisk.lastModified(path),localPath:archiveDisk.path(path),url:await archiveDisk.url(path)}), '
			+ 'exists: path => archiveDisk.exists(path), copy: (path,to) => archiveDisk.copy(path,to), move: (path,to) => archiveDisk.move(path,to), delete: path => archiveDisk.delete(path) }');
		await evaluate('const archiveOperation = (operation, path, to, deep) => archive[operation](path, operation === "list" ? deep : to)');
	} else {
		await evaluate('const archiveOperation = (operation, path, to, deep) => app().call("storage:local", {disk:'
			+ JSON.stringify(storage.disk) + ',operation,path,to,deep})');
	}
	/** Dispatches one archive operation through the ordinary console. */
	return async function readStorage(operation, path, to = '', deep = false, expectFailure = false) {
		const call = 'archiveOperation(...' + JSON.stringify([operation, path, to, deep]) + ')';
		const result = expectFailure ? call + '.then(() => false, () => true)' : call;
		return consoleValue(evaluate, result);
	};
}

/** Verifies the backup worker’s staged publication, inspection and retention operations on a named local disk. */
async function exerciseLocalStorage(edition, archives, evaluate) {
	const prepared = resolve(archives, storage.staged);
	const retained = resolve(archives, storage.retained);
	const published = resolve(archives, storage.published);
	await mkdir(dirname(prepared), { recursive: true });
	await writeFile(prepared, storage.payload);
	const previous = gzipSync(storage.previousPayload);
	await writeFile(retained, previous);
	const modified = new Date(storage.modified);
	await utimes(prepared, modified, modified);

	const archive = await bindStorage(edition, evaluate);
	/** Sorts entries because drivers may enumerate the same directory in different orders. */
	function ordered(entries) { return entries.sort((left, right) => left.path.localeCompare(right.path)); }
	const stagingDirectory = { path: dirname(storage.staged), directory: true };
	const previousFile = { path: storage.retained, directory: false };
	const stagedFile = { path: storage.staged, directory: false };
	assert.deepEqual(ordered(await archive('list', storage.folder)), ordered([stagingDirectory, previousFile]));
	assert.deepEqual(ordered(await archive('list', storage.folder, '', true)), ordered([stagingDirectory, previousFile, stagedFile]));

	const info = await archive('stat', storage.staged);
	assert.equal(info.size, Buffer.byteLength(storage.payload));
	assert.equal(info.contentType, 'application/json');
	assert.equal(new Date(info.lastModified).toISOString(), storage.modified);
	assert.equal(info.localPath, prepared);
	assert.equal(new URL(info.url).href, storage.deliveryBase + '/' + storage.staged.replace(' ', '%20'));
	assert.equal((await archive('stat', storage.retained)).contentType, 'application/gzip');

	await archive('copy', storage.staged, storage.mirror);
	assert.equal(await readFile(resolve(archives, storage.mirror), 'utf8'), storage.payload);
	assert.equal(await readFile(prepared, 'utf8'), storage.payload);
	assert.equal(await archive('move', storage.missing, storage.retained, false, true), true);
	assert.deepEqual(await readFile(retained), previous);
	await archive('move', storage.staged, storage.published);
	assert.equal(await readFile(published, 'utf8'), storage.payload);
	assert.equal(await archive('exists', storage.staged), false);
	assert.equal(await archive('exists', storage.published), true);
	assert.equal(await archive('delete', storage.mirror), true);
	assert.equal(await archive('delete', storage.mirror), false);
	await verifyLocalCopyPermissions(archives, storage, {
		copy: (from, to) => archive('copy', from, to),
		move: (from, to) => archive('move', from, to),
	});
	await exercisePathAliases(archives, archive);
	console.log(edition.name + ' Notes console verified named disk inventory, portable paths and file permissions.');
}

/** Uses the console to inspect and publish an archive whose name needs portable normalization. */
async function exercisePathAliases(archives, archive) {
	await mkdir(resolve(archives, paths.folder), { recursive: true });
	await writeFile(resolve(archives, paths.file), paths.payload);
	const entries = await archive('list', paths.directoryAlias);
	assert.deepEqual(entries, [{ path: paths.file, directory: false }]);
	for (const alias of paths.aliases) {
		const info = await archive('stat', alias);
		assert.equal(info.localPath, resolve(archives, paths.file));
		assert.equal(info.size, Buffer.byteLength(paths.payload));
	}
	await archive('copy', paths.aliases[0], paths.copyAlias);
	await archive('move', paths.copyAlias, paths.moveAlias);
	assert.equal(await archive('exists', paths.copy), false);
	assert.equal(await readFile(resolve(archives, paths.moved), 'utf8'), paths.payload);
	assert.equal(await archive('delete', paths.moveAlias), true);
	assert.equal(await archive('stat', paths.legacy, '', false, true), true);
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('data.notes-console.v1',
	context.edition.name, () => exercise(context)), { migrate: false });
