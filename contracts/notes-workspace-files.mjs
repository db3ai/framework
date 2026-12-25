import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rmdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseViewLink, viewLink } from '@db3.ai/app/views';
import { request } from './notes-process-fixture.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/workspace-files-v1.json', import.meta.url), 'utf8'));
const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
assert.equal(fixture.version, 1);

/** Writes or replaces one file using only the authenticated workspace API. */
async function save(origin, path, cookie, body, status) {
	const { data } = await request(origin, path, status, { method: 'POST', body, cookie });
	assert.equal(data.created, status === 201);
	const { file } = data;
	assert.match(file.id, idPattern);
	assert.match(file.version, idPattern);
	assert.deepEqual(parseViewLink(file.link), { kind: 'file', id: file.id });
	assert.ok(Number.isFinite(Date.parse(file.updatedAt)), 'A file must project its creation or latest-change timestamp.');
	assert.equal(file.size, Buffer.byteLength(body.content));
	return file;
}

/** Opens a latest or pinned view through the actual private download transport. */
async function download(origin, path, cookie, file, content, pinned = false) {
	const href = pinned ? viewLink({ kind: 'file', id: file.id, version: file.version }) : file.link;
	const reference = parseViewLink(href);
	const query = reference.version ? '?version=' + reference.version : '';
	const reply = await fetch(origin + path + '/' + reference.id + query, {
		headers: { Cookie: cookie }, signal: AbortSignal.timeout(10_000),
	});
	assert.equal(reply.status, 200);
	assert.equal(reply.headers.get('cache-control'), 'private, no-store');
	assert.equal(reply.headers.get('content-disposition'), 'attachment');
	assert.equal(reply.headers.get('content-type'), 'application/octet-stream');
	assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(reply.headers.get('content-length'), String(Buffer.byteLength(content)));
	assert.deepEqual(Buffer.from(await reply.arrayBuffer()), Buffer.from(content));
}

/** Checks concurrent creation yields one stable item and two distinct, readable revisions. */
async function concurrentWrites(origin, path, owner) {
	const inputs = ['parallel draft A', 'parallel draft B'];
	const outputs = await Promise.all(inputs.map(async content => {
		const reply = await fetch(origin + path, {
			method: 'POST', headers: { Origin: origin, Cookie: owner, 'Content-Type': 'application/json' },
			body: JSON.stringify({ path: 'reports/parallel.txt', content }), signal: AbortSignal.timeout(10_000),
		});
		return { status: reply.status, ...(await reply.json()) };
	}));
	assert.deepEqual(outputs.map(output => output.status).sort(), [200, 201]);
	assert.equal(outputs[0].file.id, outputs[1].file.id);
	assert.notEqual(outputs[0].file.version, outputs[1].file.version);
	for (let index = 0; index < outputs.length; index++) {
		await download(origin, path, owner, outputs[index].file, inputs[index], true);
	}
	await request(origin, path + '/' + outputs[0].file.id, 204, { cookie: owner, method: 'DELETE' });
}

/** Establishes real revisions, exercises scope checks, and retains receipts across a web restart. */
export async function writeWorkspaceFiles(origin, [workspace, sibling, foreign], owner, other) {
	const path = workspace + '/files';
	const otherPath = foreign + '/files';
	await request(origin, path, 401);
	await request(origin, path, 404, { cookie: other });
	assert.deepEqual((await request(origin, path, 200, { cookie: owner })).data.files, []);
	await request(origin, path, 403, { cookie: owner, method: 'POST', requestOrigin: 'https://other.example.test', body: fixture.initial });
	for (const pathInput of fixture.rejected) {
		await request(origin, path, 400, { cookie: owner, method: 'POST', body: { path: pathInput, content: 'Rejected input' } });
	}
	await request(origin, path, 400, { cookie: owner, method: 'POST', body: { path: 'large.txt', content: '📝'.repeat(500_001) } });
	const initial = await save(origin, path, owner, fixture.initial, 201);
	const current = await save(origin, path, owner, fixture.replacement, 200);
	assert.equal(initial.path, fixture.path);
	assert.equal(current.path, fixture.path);
	assert.equal(initial.link, current.link);
	assert.equal(current.type, 'text/markdown');
	assert.notEqual(initial.version, current.version);
	const html = await save(origin, path, owner, fixture.activeText, 201);
	assert.equal(html.type, 'text/html');
	await download(origin, path, owner, html, fixture.activeText.content);
	const empty = await save(origin, path, owner, fixture.empty, 201);
	await download(origin, path, owner, empty, '');
	await request(origin, path + '/' + empty.id, 204, { cookie: owner, method: 'DELETE' });
	await concurrentWrites(origin, path, owner);

	const foreignFile = await save(origin, otherPath, other, fixture.foreign, 201);
	await request(origin, otherPath + '/' + foreignFile.id, 404, { cookie: owner });
	await request(origin, path + '/' + current.id + '?version=' + html.version, 404, { cookie: owner });
	await request(origin, path + '/' + current.id + '?version=' + foreignFile.version, 404, { cookie: owner });
	await request(origin, path + '/' + current.id + '?version=', 400, { cookie: owner });
	await request(origin, sibling + '/files/' + current.id, 404, { cookie: owner });
	await request(origin, path + '/' + current.id, 404, { cookie: other, method: 'DELETE' });
	return { path, otherPath, initial, current, html, foreignFile };
}

/** Checks latest and pinned bytes after restart, then retires all revisions and reuses the path. */
export async function verifyRestartedWorkspaceFiles(origin, owner, saved, storage) {
	const { path, initial, current, html } = saved;
	const listed = (await request(origin, path, 200, { cookie: owner })).data.files;
	const wanted = [current, html].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.id.localeCompare(a.id));
	assert.deepEqual(listed, wanted);
	await download(origin, path, owner, current, fixture.replacement.content);
	await download(origin, path, owner, initial, fixture.initial.content, true);
	const objectPaths = await persistedObjects(storage, [initial.version, current.version]);
	const member = path + '/' + current.id;
	assert.equal(objectPaths.length, 2);
	await Promise.all(objectPaths.map(async object => assert.ok((await stat(object)).isFile())));
	let recreated;
	if (storage.edition === 'TypeScript') {
		await request(origin, member, 204, { cookie: owner, method: 'DELETE' });
		recreated = await save(origin, path, owner, fixture.initial, 201);
	} else {
		recreated = await verifyResumableRetirement(origin, path, owner, current, objectPaths[0]);
	}
	await request(origin, member, 404, { cookie: owner });
	await request(origin, path + '/' + initial.id + '?version=' + initial.version, 404, { cookie: owner });
	assert.notEqual(recreated.id, current.id);
	await request(origin, path + '/' + recreated.id + '?version=' + initial.version, 404, { cookie: owner });
	await download(origin, path, owner, recreated, fixture.initial.content);
	assert.deepEqual(await persistedObjects(storage, [initial.version, current.version]), []);
	await Promise.all(objectPaths.map(object => assert.rejects(stat(object), { code: 'ENOENT' })));
}

/** Looks up the exact on-disk objects in the disposable schema before testing physical removal. */
async function persistedObjects({ admin, schema, edition, root }, revisions) {
	const table = { TypeScript: 'media_files', Go: 'db3_go_media_files', Rust: 'db3_media_files' }[edition];
	const projection = edition === 'Go' ? "CONCAT('media/',library_id,'/',id) AS path" : 'path';
	const [rows] = await admin.query(`SELECT ${projection} FROM ${schema}.${table} WHERE id IN (?,?) ORDER BY id`, revisions);
	return rows.map(row => {
		const filename = resolve(root, row.path);
		assert.ok(filename.startsWith(root + '/'), 'Fixture object must remain in its disposable disk.');
		return filename;
	});
}

/** Forces a native disk deletion failure, then verifies the old ID can resume independently of its replacement. */
async function verifyResumableRetirement(origin, path, owner, current, object) {
	const member = path + '/' + current.id;
	const preserved = object + '.test-copy';
	await rename(object, preserved);
	try {
		await mkdir(object);
		try {
			await request(origin, member, 500, { cookie: owner, method: 'DELETE' });
			await request(origin, member, 404, { cookie: owner });
			await request(origin, member + '?version=' + current.version, 404, { cookie: owner });
		} finally {
			await rmdir(object);
		}
	} finally {
		await rename(preserved, object);
	}
	const recreated = await save(origin, path, owner, fixture.initial, 201);
	await request(origin, member, 204, { cookie: owner, method: 'DELETE' });
	return recreated;
}

/** Verifies the stable view follows the actual workspace owner after the account merge. */
export async function verifyMergedWorkspaceFiles(origin, owner, oldOwner, { otherPath, foreignFile }) {
	await download(origin, otherPath, owner, foreignFile, fixture.foreign.content, true);
	await request(origin, otherPath + '/' + foreignFile.id, 401, { cookie: oldOwner });
}

/** Confirms generated starters include the reusable versioned media code and Notes routes. */
export async function verifyPackagedWorkspaceFiles(origin, owner) {
	const { data } = await request(origin, '/api/note-workspaces', 201, {
		method: 'POST', cookie: owner, body: { name: 'Packaged files' },
	});
	const path = '/api/note-workspaces/' + data.workspace.id + '/files';
	const initial = await save(origin, path, owner, fixture.initial, 201);
	const current = await save(origin, path, owner, fixture.replacement, 200);
	assert.equal(initial.link, current.link);
	await download(origin, path, owner, current, fixture.replacement.content);
	await download(origin, path, owner, initial, fixture.initial.content, true);
}
