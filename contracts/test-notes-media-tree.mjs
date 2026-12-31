import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, request, start } from './notes-process-fixture.mjs';

const [go, rust] = process.argv.slice(2);
assert.ok(go && rust);
const fixture = JSON.parse(await readFile(new URL('fixtures/media-tree-v1.json', import.meta.url), 'utf8'));
const notes = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
const writeDisk = 'workspace-files';
const launch = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Starts a local Notes host using disposable storage and simulated external providers. */
async function serve({ schema, edition, env, root }) {
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const files = resolve(root, schema);
	const stop = await start({ ...edition, ...launch[edition.name], env: {
		...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
		DB3_DEMO_AI_MODE: 'simulated', QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '',
		DB3_NOTES_FILES: files, DB3_DEMO_DATA_ROOT: files, DB3_NOTES_DISK: writeDisk,
		DB3_STORAGE_DISKS: JSON.stringify({ [writeDisk]: { driver: 'local', root: resolve(files, 'named-disk') } }),
		DB3_NOTES_CACHE_STORE: 'memory',
	} });
	return { origin, stop };
}

/** Uses the ordinary binary attachment endpoint to seed a file without a browser item. */
async function uploadExisting(origin, note, cookie) {
	const response = await fetch(origin + `/api/notes/${note}/attachments`, {
		method: 'POST', signal: AbortSignal.timeout(12_000),
		headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-Filename': fixture.filename },
		body: fixture.fileContents,
	});
	const body = await response.json();
	assert.equal(response.status, 201, JSON.stringify(body));
	return body.attachment;
}

/** Checks the tree relationships independently from immutable attachment metadata. */
function checkTree(items, file, placements) {
	const [root, parent, folder] = items.filter(item => item.type !== 'file');
	assert.deepEqual(items.filter(item => item.type !== 'file').map(item => item.path), ['/', ...fixture.folders]);
	assert.deepEqual(root, { id: root.id, rootId: null, parentId: null, fileId: null, type: 'root', name: 'Root', path: '/', meta: null });
	assert.equal(parent.type, 'dir');
	assert.equal(folder.type, 'dir');
	assert.equal(parent.parentId, root.id);
	assert.equal(parent.rootId, root.id);
	assert.equal(folder.parentId, parent.id);
	assert.equal(folder.rootId, root.id);
	const placed = items.filter(item => item.type === 'file');
	assert.deepEqual(placed.map(item => item.name).sort(), [...fixture.numberedNames].sort());
	assert.deepEqual(placed.map(item => item.id).sort(), placements.map(item => item.id).sort());
	for (const item of placed) {
		assert.equal(item.path, folder.path + '/' + item.name);
		assert.equal(item.fileId, file.id);
		assert.equal(item.rootId, root.id);
		assert.equal(item.parentId, folder.id);
		assert.deepEqual(item.meta, placements.find(placement => placement.id === item.id).meta);
	}
}

/** Confirms a normal workspace write uses the same persisted catalog as other visible media. */
async function writeWorkspace({ admin, schema, edition }, origin, owner, other) {
	const workspace = fixture.workspace;
	const { data } = await request(origin, '/api/note-workspaces', 201, {
		method: 'POST', cookie: owner.cookie, body: { name: 'Media evidence' },
	});
	const route = `/api/note-workspaces/${data.workspace.id}/files`;
	const write = { method: 'POST', cookie: owner.cookie };
	const first = (await request(origin, route, 201, {
		...write, body: { path: workspace.file, content: workspace.initial },
	})).data.file;
	await request(origin, route, 409, {
		...write, body: { path: workspace.folder, content: 'The directory already owns this path.' },
	});
	await request(origin, route, 409, {
		...write, body: { path: workspace.file + '/blocked.txt', content: 'The file already owns this path.' },
	});
	await request(origin, route, 404, other);
	const updates = await Promise.all([0, 1].map(() => request(origin, route, 200, {
		...write, body: { path: workspace.file, content: workspace.replacement },
	})));
	const edits = route + '/' + first.id + '/versions';
	await request(origin, edits, 404, { method: 'POST', cookie: other.cookie, body: { content: 'Denied' } });
	await request(origin, edits, 400, { ...write, body: { content: 'Rejected', path: '/other.txt' } });
	const revisions = await Promise.all(workspace.revisionsById.map(async content => {
		const { data: { file } } = await request(origin, edits, 201, { ...write, body: { content } });
		return { file, content };
	}));
	const history = [
		{ file: first, content: workspace.initial },
		...updates.map(update => ({ file: update.data.file, content: workspace.replacement })),
		...revisions,
	];
	assert.ok(history.every(({ file }) => file.id === first.id && file.link === first.link && file.type === first.type && file.path === first.path));
	assert.equal(new Set(history.map(({ file }) => file.version)).size, history.length);
	const [current] = (await request(origin, route, 200, owner)).data.files;
	assert.ok(revisions.some(({ file }) => file.version === current.version));

	const tables = {
		TypeScript: { items: 'media_items', files: 'media_files', disk: 'disk' },
		Go: { items: 'db3_go_media_items', files: 'db3_go_media_files', disk: 'disk_name' },
		Rust: { items: 'db3_media_items', files: 'db3_media_files', disk: 'disk' },
	}[edition.name];
	const [rows] = await admin.query(`SELECT i.id,i.file_id AS head,i.root_id AS root,i.parent_id AS parent,i.path
		FROM ??.?? i JOIN ??.?? selected ON selected.library_id=i.library_id AND selected.id=?
		ORDER BY i.path`, [schema, tables.items, schema, tables.items, current.id]);
	assert.deepEqual(rows.map(node => node.path), ['/', workspace.folder, workspace.file]);
	assert.deepEqual(rows.map(node => [node.root, node.parent]), [[null, null], [rows[0].id, rows[0].id], [rows[0].id, rows[1].id]]);
	assert.equal(rows[2].id, current.id);
	assert.equal(rows[2].head, current.version);
	const [saved] = await admin.query(`SELECT f.?? AS disk,COUNT(*) AS count FROM ??.?? f
		JOIN ??.?? i ON i.library_id=f.library_id WHERE i.id=? GROUP BY f.??`,
	[tables.disk, schema, tables.files, schema, tables.items, current.id, tables.disk]);
	assert.deepEqual(saved.map(row => [row.disk, Number(row.count)]), [[writeDisk, history.length]],
		'Every committed revision must use the configured disk.');
	return { route, current, history };
}

/** Checks every immutable revision, the current head and path reuse after a process restart. */
async function checkWorkspace(origin, owner, { route, current, history }) {
	const workspace = fixture.workspace;
	const member = route + '/' + current.id;
	assert.deepEqual((await request(origin, route, 200, owner)).data.files, [current]);
	for (const { file, content } of history) {
		const query = file.version === current.version ? '' : '?version=' + file.version;
		const download = await fetch(origin + member + query, {
			headers: { Cookie: owner.cookie }, signal: AbortSignal.timeout(12_000),
		});
		assert.equal(download.status, 200);
		assert.equal(await download.text(), content);
	}
	await request(origin, member, 204, { method: 'DELETE', cookie: owner.cookie });
	assert.deepEqual((await request(origin, route, 200, owner)).data.files, []);
	const { data } = await request(origin, route, 201, {
		method: 'POST', cookie: owner.cookie, body: { path: workspace.file, content: workspace.initial },
	});
	assert.notEqual(data.file.id, current.id);
	await request(origin, member + '/versions', 404, { method: 'POST', cookie: owner.cookie, body: { content: 'A stale edit' } });
	await request(origin, route + '/' + data.file.id + '?version=' + history[0].file.version, 404, owner);
	assert.deepEqual((await request(origin, route, 200, owner)).data.files, [data.file]);
}

await withNotesDatabase(go, rust, async context => {
	let host = await serve(context);
	try {
		const { origin } = host;
		const owner = await request(origin, '/api/register', 201, { method: 'POST', body: notes.owner });
		const other = await request(origin, '/api/register', 201, { method: 'POST', body: notes.other });
		assert.ok(owner.cookie && other.cookie);
		const create = { method: 'POST', cookie: owner.cookie, body: notes.note };
		const { data: { note: primary } } = await request(origin, '/api/notes', 201, create);
		const { data: { note: sibling } } = await request(origin, '/api/notes', 201, create);
		const file = await uploadExisting(origin, primary.id, owner.cookie);
		const collection = '/api/notes/' + primary.id + '/attachments';
		const tree = '/api/notes/' + primary.id + '/attachment-tree';
		const member = collection + '/' + file.id;
		assert.deepEqual((await request(origin, collection, 200, owner)).data.attachments, [file]);
		assert.deepEqual((await request(origin, tree, 200, owner)).data.items, []);
		await request(origin, tree, 404, other);
		const refused = { method: 'POST', cookie: owner.cookie, body: { folderPath: fixture.foreignFolder } };
		await request(origin, `/api/notes/${sibling.id}/attachments/${file.id}/placements`, 404, refused);
		assert.deepEqual((await request(origin, `/api/notes/${sibling.id}/attachment-tree`, 200, owner)).data.items, []);
		await request(origin, member + '/placements', 404, { ...refused, cookie: other.cookie });
		await request(origin, member + '/placements', 400, { ...refused, body: { folderPath: fixture.invalidFolder } });
		assert.deepEqual((await request(origin, tree, 200, owner)).data.items, []);
		const placements = await Promise.all(fixture.numberedNames.map(async (_, number) => {
			const meta = { number };
			const { data: { item } } = await request(origin, member + '/placements', 201, {
				method: 'POST', cookie: owner.cookie, body: { folderPath: fixture.folderInput, meta },
			});
			assert.deepEqual(item.meta, meta);
			return item;
		}));
		const before = await request(origin, tree, 200, owner);
		assert.match(before.headers.get('cache-control') ?? '', /\bno-store\b/);
		checkTree(before.data.items, file, placements);
		await request(origin, member + '/placements', 400, { ...refused, body: { folderPath: placements[0].path + '/Blocked' } });
		assert.deepEqual((await request(origin, tree, 200, owner)).data, before.data);
		const workspace = await writeWorkspace(context, origin, owner, other);
		assert.equal((await host.stop()).code, 0);
		host = null;
		host = await serve(context);
		assert.deepEqual((await request(host.origin, tree, 200, owner)).data, before.data);
		await checkWorkspace(host.origin, owner, workspace);
		const download = await fetch(host.origin + member, { headers: { Cookie: owner.cookie, Origin: host.origin }, signal: AbortSignal.timeout(12_000) });
		assert.equal(download.status, 200);
		assert.equal(await download.text(), fixture.fileContents);
		await request(host.origin, member, 204, { method: 'DELETE', cookie: owner.cookie });
		const { data: { items } } = await request(host.origin, tree, 200, owner);
		assert.deepEqual(items, before.data.items.filter(item => item.type !== 'file'));
		console.log(context.edition.name + ' Notes retained scoped placements and revisions by item ID through concurrent edits, restart and retirement.');
	} finally {
		if (host) assert.equal((await host.stop()).code, 0);
	}
});
