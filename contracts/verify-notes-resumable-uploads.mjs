import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { request } from './notes-process-fixture.mjs';

const contract = JSON.parse(await readFile(new URL('fixtures/consumer-resumable-upload-v1.json', import.meta.url), 'utf8'));
assert.equal(contract.format, 1);
const { protocol, notes, status } = contract;
const workspacePath = '/api/note-workspaces';
const [first, last] = notes.parts.map(part => Buffer.from(part));
const contents = Buffer.concat([first, last]);

/** Creates an account and admits the Notes workspace feature in the account's new workspace. */
async function createWorkspace(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name, email: `${name.toLowerCase()}@example.test`, password: 'Isolated Notes 123!' },
	});
	assert.ok(cookie);
	const { data: { workspace } } = await request(origin, workspacePath, 201, { method: 'POST', cookie, body: { name } });
	await request(origin, `${workspacePath}/${workspace.id}/plugin`, 200, { method: 'PUT', cookie, body: { active: true } });
	return { workspace: workspace.id, cookie };
}

/** Exercises the app's public resumable upload route using an actual authenticated Notes session. */
async function uploadRequest(origin, path, cookie, method, expectedStatus, headers = {}, body) {
	const response = await fetch(new URL(path, origin), {
		method, headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), 'Tus-Resumable': protocol.version, ...headers },
		body, signal: AbortSignal.timeout(12_000),
	});
	const text = await response.text();
	assert.equal(response.status, expectedStatus, `${method} ${new URL(path, origin).pathname}: ${text.slice(0, 800)}`);
	return { headers: response.headers, data: text ? JSON.parse(text) : null };
}

/** Sends one part at the selected byte offset and checks the public response. */
function putPart(origin, address, cookie, offset, bytes, expectedStatus) {
	return uploadRequest(origin, address, cookie, 'PATCH', expectedStatus, {
		'Content-Type': protocol.partContentType, 'Upload-Offset': String(offset),
	}, bytes);
}

/** Starts one session and checks that the response address stays on the owned test server. */
async function openUpload(origin, path, cookie, size, name) {
	const { headers } = await uploadRequest(origin, path, cookie, 'POST', status.started, {
		'Upload-Length': String(size), 'X-File-Name': encodeURIComponent(name),
	});
	assert.equal(headers.get('tus-resumable'), protocol.version);
	assert.equal(headers.get('upload-offset'), '0');
	const address = headers.get('location');
	assert.match(address ?? '', new RegExp(`^${path}/[a-f0-9]{32}$`));
	return address;
}

/** Reads a finished receipt's private file through the Notes route and compares its exact bytes. */
async function verifySavedFile(origin, path, cookie, id, bytes) {
	assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	const saved = await fetch(origin + path + '/' + id, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000) });
	assert.equal(saved.status, 200);
	assert.deepEqual(Buffer.from(await saved.arrayBuffer()), bytes);
}

/** Proves the package's public route, process replacement, scope and delivery replay behavior. */
export async function verifyRoutes(origin, replace, stagingDirectory, flatStage = false) {
	const { workspace, cookie } = await createWorkspace(origin, 'Owner');
	const other = await createWorkspace(origin, 'Viewer');
	const path = notes.uploadPath.replace('{workspace}', workspace);
	await uploadRequest(origin, path, cookie, 'POST', status.overLimit, {
		'Upload-Length': String(notes.maxBytes + 1), 'X-File-Name': encodeURIComponent(notes.fileName),
	});
	const address = await openUpload(origin, path, cookie, contents.length, notes.fileName);
	await uploadRequest(origin, address, undefined, 'HEAD', status.signedOut);
	await uploadRequest(origin, address, other.cookie, 'HEAD', status.missing);
	await uploadRequest(origin, address.replace(workspace, other.workspace), cookie, 'HEAD', status.missing);
	const received = await putPart(origin, address, cookie, 0, first, status.partAccepted);
	assert.equal(received.headers.get('upload-offset'), String(first.length));
	await putPart(origin, address, cookie, 0, first, status.wrongOffset);
	await replace();
	const id = address.split('/').at(-1);
	const stage = stagingDirectory && join(stagingDirectory, id);
	const statePath = stage && (flatStage ? stage + '.json' : join(stage, 'state.json'));
	const partPath = stage && (flatStage ? stage + '.part' : join(stage, 'bytes'));
	const unfinished = statePath && await readFile(statePath);
	const saved = await uploadRequest(origin, address, cookie, 'HEAD', status.offset);
	assert.equal(saved.headers.get('upload-offset'), String(first.length));
	assert.equal(saved.headers.get('upload-length'), String(contents.length));
	const final = await putPart(origin, address, cookie, first.length, last, status.finished);
	assert.equal(final.headers.get('upload-offset'), String(contents.length));
	assert.equal(final.data.file.name, notes.fileName);
	await replace();
	const repeated = await putPart(origin, address, cookie, first.length, last, status.replayed);
	assert.deepEqual(repeated.data, final.data);
	await verifySavedFile(origin, path, cookie, final.data.file.id, contents);
	if (stage) {
		// Recreate the native failure window after the media transaction but before its staging receipt.
		await replace(async function restoreUnfinishedStage() {
			await writeFile(partPath, contents, { mode: 0o600 });
			await writeFile(statePath, unfinished);
		});
		const state = await uploadRequest(origin, address, cookie, 'HEAD', status.offset);
		assert.equal(state.headers.get('upload-offset'), String(contents.length));
		const recovered = await putPart(origin, address, cookie, contents.length, Buffer.alloc(0), status.finished);
		assert.deepEqual(recovered.data, final.data);
	}
	const listing = await request(origin, `${workspacePath}/${workspace}/files`, 200, { cookie });
	assert.deepEqual(listing.data.files.map(({ id }) => id), [final.data.file.id]);
	const cancelled = await openUpload(origin, path, cookie, first.length, 'cancelled.txt');
	const plugin = `${workspacePath}/${workspace}/plugin`;
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: false } });
	await uploadRequest(origin, cancelled, cookie, 'HEAD', status.missing);
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: true } });
	await uploadRequest(origin, cancelled, cookie, 'DELETE', status.cancelled);
	await uploadRequest(origin, cancelled, cookie, 'HEAD', status.missing);
	return { cookie, path };
}

/** Uses the published browser client to recover an intentionally lost, already committed part response. */
export async function verifyClient(project, origin, { cookie, path }) {
	const resolvePackage = createRequire(join(project, 'package.json'));
	const client = pathToFileURL(resolvePackage.resolve('@db3.ai/app/media/upload-client')).href;
	const { uploadFile } = client.endsWith('.ts')
		? await (await import('tsx/esm/api')).tsImport(client, import.meta.url)
		: await import(client);
	const bytes = Buffer.alloc(notes.clientFileBytes, 'r');
	const file = new File([bytes], notes.clientFileName, { type: 'text/plain' });
	const methods = [];
	const progress = [];
	let lost = false;
	const result = await uploadFile(origin + path, file, {
		partBytes: notes.clientPartBytes, signal: AbortSignal.timeout(15_000), headers: { Origin: origin, Cookie: cookie },
		/** Records the client's progress using the published upload callback. */
		onProgress(sent) { progress.push(sent); },
		/** Discards one real server receipt after the server has committed the part. */
		async fetch(input, init) {
			const url = new URL(input, origin);
			assert.equal(url.origin, origin);
			methods.push(init.method);
			const response = await fetch(url, init);
			if (init.method === 'PATCH' && !lost && response.status === status.partAccepted) {
				lost = true;
				await response.arrayBuffer();
				throw new TypeError('Fixture discarded a confirmed part response.');
			}
			return response;
		},
	});
	assert.deepEqual(methods, contract.clientMethodsAfterLostPartReply);
	assert.equal(progress.at(-1), bytes.length);
	await verifySavedFile(origin, path, cookie, result.file.id, bytes);
	return methods;
}

/** Verifies the app-owned disk route with non-media bytes and two independently addressed disks. */
export async function verifyDiskRoutes(origin, replace, fixture) {
	const { workspace, cookie } = await createWorkspace(origin, 'DiskOwner');
	const other = await createWorkspace(origin, 'DiskViewer');
	const route = fixture.uploadPath.replace('{workspace}', workspace);
	const raw = Buffer.from('Previous file contents.');
	const parts = fixture.parts.map(part => Buffer.from(part, 'base64'));
	const complete = Buffer.concat(parts);
	const options = new URLSearchParams({ disk: fixture.disk, path: fixture.destination });
	const target = route + '?' + options;
	const headers = { Origin: origin, Cookie: cookie, 'X-File-Name': encodeURIComponent(fixture.filename) };
	/** Reads through the app and compares the exact bytes at its selected disk path. */
	async function verifyDiskFile(address, expected, viewer = cookie, expectedStatus = 200) {
		const response = await fetch(new URL(address, origin), {
			headers: { Cookie: viewer }, signal: AbortSignal.timeout(12_000),
		});
		assert.equal(response.status, expectedStatus, address);
		if (expected) assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
		else await response.arrayBuffer();
	}
	/** Exercises the raw route without asking the app to stage the request. */
	async function rawUpload(address, expected, bytes = raw, name = fixture.filename) {
		const response = await fetch(origin + address, {
			method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) },
			body: bytes, signal: AbortSignal.timeout(12_000),
		});
		assert.equal(response.status, 201);
		assert.deepEqual(await response.json(), expected);
	}
	const named = { disk: fixture.disk, path: fixture.destination };
	await rawUpload(target, named);
	await rawUpload(route, { disk: 'local', path: fixture.defaultPath });
	const localPath = route + '?' + new URLSearchParams({ path: fixture.defaultPath });
	await verifyDiskFile(target, raw);
	await verifyDiskFile(localPath, raw);

	const declaration = { 'Upload-Length': String(complete.length), 'X-File-Name': headers['X-File-Name'] };
	await uploadRequest(origin, route + '?disk=unknown', cookie, 'POST', 404, declaration);
	await uploadRequest(origin, route + '?path=%2F', cookie, 'POST', 400, declaration);
	await uploadRequest(origin, target, cookie, 'POST', 400, { ...declaration, 'Upload-Length': String(fixture.maxBytes + 1) });
	const { headers: startHeaders } = await uploadRequest(origin, target, cookie, 'POST', status.started, declaration);
	const address = startHeaders.get('location');
	assert.ok(address?.startsWith(route + '/'));
	const continuation = new URL(address, origin);
	assert.equal(continuation.origin, origin);
	assert.equal(continuation.search, new URL(target, origin).search);
	assert.match(continuation.pathname.slice(route.length + 1), /^[a-f0-9]{32}$/);
	assert.equal(startHeaders.get('upload-offset'), '0');
	await uploadRequest(origin, address, undefined, 'HEAD', 401);
	await uploadRequest(origin, address, other.cookie, 'HEAD', 404);
	await uploadRequest(origin, address.replace(workspace, other.workspace), other.cookie, 'HEAD', 404);
	await putPart(origin, address, cookie, 0, parts[0], status.partAccepted);
	await verifyDiskFile(target, raw);
	await replace();
	const current = await uploadRequest(origin, address, cookie, 'HEAD', status.offset);
	assert.equal(current.headers.get('upload-offset'), String(parts[0].length));
	assert.equal(current.headers.get('upload-length'), String(complete.length));
	const saved = await putPart(origin, address, cookie, parts[0].length, parts[1], status.finished);
	assert.deepEqual(saved.data, named);
	await replace();
	const replay = await putPart(origin, address, cookie, parts[0].length, parts[1], status.replayed);
	assert.deepEqual(replay.data, named);
	await verifyDiskFile(target, complete);
	await verifyDiskFile(target, undefined, other.cookie, 404);
	await verifyDiskFile(localPath, raw);

	if (fixture.import) await verifyTypedDiskUpload(origin, fixture.import, workspace, cookie, route, rawUpload, verifyDiskFile);
	const listing = await request(origin, `${workspacePath}/${workspace}/files`, 200, { cookie });
	assert.deepEqual(listing.data.files, []);
}

/** Checks size overrides in the actual typed route while keeping the general disk route independent. */
async function verifyTypedDiskUpload(origin, imports, workspace, cookie, route, rawUpload, verifyDiskFile) {
	const importRoute = imports.path.replace('{workspace}', workspace);
	const pdf = Buffer.alloc(imports.defaultLimit + 4096, 'x');
	pdf.write('%PDF-1.7\n');
	const pdfDeclaration = { 'Upload-Length': String(pdf.length), 'X-File-Name': imports.filename };
	await uploadRequest(origin, importRoute, cookie, 'POST', 400, { ...pdfDeclaration, 'X-File-Name': 'oversized.txt' });
	await uploadRequest(origin, importRoute, cookie, 'POST', 400, { ...pdfDeclaration, 'X-File-Name': 'unsupported.bin' });
	await uploadRequest(origin, importRoute, cookie, 'POST', 400, { ...pdfDeclaration, 'Upload-Length': String(imports.pdfLimit + 1) });
	const pdfReceipt = { disk: 'local', path: '/' + imports.filename };
	await rawUpload(importRoute, pdfReceipt, pdf, imports.filename);
	const pdfRead = route + '?' + new URLSearchParams({ path: pdfReceipt.path });
	await verifyDiskFile(pdfRead, pdf);
	const { headers: pdfStart } = await uploadRequest(origin, importRoute, cookie, 'POST', 201, pdfDeclaration);
	const pdfAddress = pdfStart.get('location');
	assert.ok(pdfAddress?.startsWith(importRoute + '/'));
	await putPart(origin, pdfAddress, cookie, 0, pdf.subarray(0, imports.defaultLimit), 204);
	const pdfDone = await putPart(origin, pdfAddress, cookie, imports.defaultLimit, pdf.subarray(imports.defaultLimit), 201);
	assert.deepEqual(pdfDone.data, pdfReceipt);
	await verifyDiskFile(pdfRead, pdf);

}
