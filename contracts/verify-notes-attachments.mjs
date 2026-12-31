import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { startLoopbackS3 } from './loopback-s3.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/notes-attachments-v1.json', import.meta.url), 'utf8'));
const multipart = JSON.parse(await readFile(new URL('fixtures/storage-s3-multipart-v1.json', import.meta.url), 'utf8'));
const mimeType = 'application/octet-stream';
export const localAttachmentBudget = fixture.maxBytes;
export const typedAttachmentBudget = fixture.typed.maxBytes;
export const remoteAttachmentBudget = multipart.budgetBytes;

/** Starts the synthetic private bucket and refuses the first eligible multipart completion. */
export function startNotesAttachmentBucket() {
	let rejectedKey;
	return startLoopbackS3({
		bucket: 'notes-contract', prefix: 'private-notes', maxBytes: remoteAttachmentBudget,
		/** Refuses one object until Notes discards its incomplete upload. */
		multipartFailure({ phase, key }) {
			if (phase !== 'complete') return;
			rejectedKey ??= key;
			if (key === rejectedKey) return { status: 200, body: '<CompleteMultipartUploadResult/>' };
		},
	});
}

/** Exercises authorization, adoption and bounds on an edition's normal server before restart. */
export async function verifyNotesAttachments(origin, owner, other, request, disk) {
	const createNote = async () => (await request(origin, '/api/notes', 201, {
		method: 'POST', cookie: owner, body: fixture.note,
	})).data.note.id;
	const [id, otherNote] = await Promise.all([createNote(), createNote()]);
	const note = '/api/notes/' + id;
	const collection = note + '/attachments';
	const firstBytes = Buffer.from(fixture.binaryContentBase64, 'base64');
	const secondBytes = Buffer.alloc(fixture.maxBytes, 0xe2);

	await exchange(origin, collection, 401);
	await exchange(origin, collection, 404, { cookie: other });
	assert.deepEqual(await list(origin, collection, owner), []);
	const upload = (status, body, options = {}) => exchange(origin, collection, status, {
		cookie: owner, method: 'POST', body, type: mimeType, name: fixture.filename, ...options,
	});
	await upload(401, firstBytes, { cookie: undefined });
	await upload(404, firstBytes, { cookie: other });
	await upload(403, firstBytes, { origin: fixture.foreignOrigin });
	await upload(415, firstBytes, { type: 'application/json' });
	await upload(400, firstBytes, { name: '../outside.txt' });
	await upload(400, Buffer.alloc(0));
	await upload(413, Buffer.alloc(fixture.maxBytes + 1));

	const uploads = await Promise.all([upload(201, firstBytes), upload(201, secondBytes)]);
	const [first, second] = await Promise.all(uploads.map(async reply => (await reply.json()).attachment));
	for (const [file, bytes] of [[first, firstBytes], [second, secondBytes]]) {
		assert.match(file.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
		assert.deepEqual(file, { id: file.id, name: fixture.filename, size: bytes.length, mimeType });
		await download(origin, collection, file, owner, bytes);
	}
	assert.notEqual(first.id, second.id);
	await upload(413, excessChunks());
	await exchange(origin, collection + '/' + first.id, 404, { cookie: other });
	await exchange(origin, collection + '/' + first.id, 404, { cookie: other, method: 'DELETE' });
	await exchange(origin, '/api/notes/' + otherNote + '/attachments/' + first.id, 404, { cookie: owner });
	await exchange(origin, '/api/notes/' + otherNote + '/attachments/' + first.id, 404, { cookie: owner, method: 'DELETE' });
	await request(origin, note, 409, { method: 'DELETE', cookie: owner });
	assert.equal((await request(origin, note, 200, { cookie: owner })).data.note.body, fixture.note.body);
	assert.deepEqual(await list(origin, collection, owner), [first, second].sort((a, b) => b.id.localeCompare(a.id)));
	assert.equal(await storedFiles(disk), 2, 'Discard failed uploads and retain both adopted files.');
	return { note, collection, owner, files: [[first, firstBytes], [second, secondBytes]], disk };
}

/** Confirms that SQL metadata and private streams survive a new host, then removes the files and note. */
export async function verifyNotesAttachmentsAfterRestart(origin, state, request) {
	const { note, collection, owner, files, disk } = state;
	assert.deepEqual(await list(origin, collection, owner), files.map(([file]) => file).sort((a, b) => b.id.localeCompare(a.id)));
	for (const [file, bytes] of files) {
		await download(origin, collection, file, owner, bytes);
		await exchange(origin, collection + '/' + file.id, 204, { cookie: owner, method: 'DELETE' });
		await exchange(origin, collection + '/' + file.id, 404, { cookie: owner });
	}
	assert.deepEqual(await list(origin, collection, owner), []);
	assert.equal(await storedFiles(disk), 0, 'Remove private bytes when an attachment is deleted.');
	await request(origin, note, 200, { method: 'DELETE', cookie: owner });
	await exchange(origin, collection, 404, { cookie: owner });
}

/** Checks counted bytes while the server is still reading a declared type's signature. */
export async function verifyTypedAttachmentBudget(origin, state) {
	const { collection, owner, files, disk } = state;
	const { filename: name, mimeType: type, maxBytes, content } = fixture.typed;
	const bytes = Buffer.from(content);
	assert.equal(bytes.length, maxBytes);
	const headers = { method: 'POST', cookie: owner, name, type };
	const previous = await list(origin, collection, owner);
	await exchange(origin, collection, 413, { ...headers, body: chunks(Buffer.concat([bytes, Buffer.from('\n')])) });
	assert.deepEqual(await list(origin, collection, owner), previous);
	assert.equal(await storedFiles(disk), files.length);

	const reply = await exchange(origin, collection, 201, { ...headers, body: chunks(bytes) });
	const { attachment } = await reply.json();
	assert.match(attachment.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	assert.deepEqual(attachment, { id: attachment.id, name, size: maxBytes, mimeType: type });
	await download(origin, collection, attachment, owner, bytes);
	await exchange(origin, collection + '/' + attachment.id, 204, { cookie: owner, method: 'DELETE' });
	assert.deepEqual(await list(origin, collection, owner), previous);
	assert.equal(await storedFiles(disk), files.length);
}

/** Uploads multiple parts to the selected bucket and preserves the original local files. */
export async function verifyRemoteAttachment(origin, state, other, provider) {
	const { collection, owner, files, disk } = state;
	const { objects } = provider;
	for (const [file, bytes] of files) await download(origin, collection, file, owner, bytes);
	assert.equal(objects.size, 0, 'Selecting a new write disk cannot relocate existing bytes.');
	const bytes = Buffer.concat(multipart.segments.map(segment => Buffer.alloc(segment.size, segment.byte)));
	await exchange(origin, collection, 413, {
		method: 'POST', cookie: owner, name: fixture.filename, type: mimeType, body: excessChunks(remoteAttachmentBudget),
	});
	assert.equal(objects.size, 0, 'Rejected streams must leave the bucket empty.');
	assert.equal(provider.multipart.uploads.size, 0);
	assert.equal(provider.multipart.aborted.length, 1, 'An oversized stream must abort its admitted multipart upload.');
	await exchange(origin, collection, 500, {
		method: 'POST', cookie: owner, name: fixture.filename, type: mimeType, body: chunks(bytes),
	});
	assert.deepEqual(await list(origin, collection, owner), files.map(([file]) => file).sort((a, b) => b.id.localeCompare(a.id)));
	assert.equal(objects.size, 0, 'An unconfirmed upload must leave the bucket empty.');
	assert.equal(provider.multipart.uploads.size, 0);
	assert.equal(provider.multipart.aborted.length, 2);
	const reply = await exchange(origin, collection, 201, {
		method: 'POST', cookie: owner, name: fixture.filename, type: mimeType, body: chunks(bytes),
	});
	const { attachment } = await reply.json();
	assert.match(attachment.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
	assert.deepEqual(attachment, { id: attachment.id, name: fixture.filename, size: bytes.length, mimeType });
	assert.equal(objects.size, 1);
	assert.deepEqual([...objects.values()][0], bytes);
	assert.equal(provider.multipart.completed.length, 1);
	assert.ok(provider.multipart.completed[0].sizes.length > 1);
	assert.equal(await storedFiles(disk), files.length, 'The second upload host must leave its old local files intact.');
	await exchange(origin, collection + '/' + attachment.id, 404, { cookie: other });
	await download(origin, collection, attachment, owner, bytes);
	state.files.push([attachment, bytes]);
	return attachment;
}

/** Confirms a missing disk throws without changing the file's visibility, ownership or bytes. */
export async function verifyUnavailableAttachmentDisk(origin, state, remote, objects) {
	const { collection, owner, files } = state;
	await exchange(origin, collection + '/' + remote.id, 500, { cookie: owner });
	await exchange(origin, collection + '/' + remote.id, 500, { method: 'DELETE', cookie: owner });
	assert.deepEqual(await list(origin, collection, owner), files.map(([file]) => file).sort((a, b) => b.id.localeCompare(a.id)));
	const [local, bytes] = files[0];
	await download(origin, collection, local, owner, bytes);
	assert.equal(objects.size, 1, 'A temporarily unavailable disk must retain the original object.');
}

/** Sends an upload without a Content-Length header. */
async function* chunks(bytes) {
	yield bytes.subarray(0, 3);
	yield bytes.subarray(3);
}

/** Sends media without a JSON transformation and verifies the portable status code. */
async function exchange(origin, path, status, options = {}) {
	const { method = 'GET', cookie, body, type, name } = options;
	const headers = { Origin: options.origin ?? origin };
	if (cookie) headers.Cookie = cookie;
	if (type) headers['Content-Type'] = type;
	if (name) headers['X-Filename'] = name;
	const reply = await fetch(origin + path, {
		method, body, headers, ...(body?.[Symbol.asyncIterator] ? { duplex: 'half' } : {}),
		signal: AbortSignal.timeout(12_000),
	});
	if (reply.status !== status) {
		const type = reply.headers.get('content-type') ?? '';
		const detail = type.includes('json') || type.startsWith('text/') ? (await reply.text()).slice(0, 250) : '<binary>';
		assert.equal(reply.status, status, method + ' ' + path + ': ' + detail);
	}
	if (![200, 201].includes(status)) await reply.body?.cancel();
	return reply;
}

/** Reads only portable metadata from the authorized listing. */
async function list(origin, collection, cookie) {
	return (await (await exchange(origin, collection, 200, { cookie })).json()).attachments;
}

/** Inspects the private response policy and compares the full original binary content. */
async function download(origin, collection, file, cookie, bytes) {
	const reply = await exchange(origin, collection + '/' + file.id, 200, { cookie });
	assert.equal(reply.headers.get('content-type'), mimeType);
	assert.equal(reply.headers.get('content-disposition'), 'attachment; filename="' + file.name + '"');
	assert.equal(reply.headers.get('cache-control'), 'private, no-store');
	assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(reply.headers.get('content-length'), String(file.size));
	assert.deepEqual(Buffer.from(await reply.arrayBuffer()), bytes);
}

/** Supplies an oversized upload without a Content-Length header. */
async function* excessChunks(maximum = fixture.maxBytes) {
	const part = Buffer.alloc(64 * 1024);
	for (let sent = 0; sent < maximum; sent += part.length) yield part.subarray(0, Math.min(part.length, maximum - sent));
	yield Buffer.from([1]);
}

/** Counts concrete bytes and staging files only inside the isolated disk for this edition. */
async function storedFiles(disk) {
	const entries = await readdir(disk, { recursive: true, withFileTypes: true });
	return entries.filter(entry => entry.isFile()).length;
}
