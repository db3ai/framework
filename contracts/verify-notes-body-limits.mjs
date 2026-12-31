import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request } from './notes-process-fixture.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/notes-http-body-limits-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
export const attachmentBytes = fixture.attachmentBytes;

/** Pads valid JSON with whitespace without changing the input seen by its route. */
function jsonBytes(value, length) {
	const encoded = Buffer.from(JSON.stringify(value));
	assert.ok(encoded.length <= length);
	const body = Buffer.alloc(length, 0x20);
	encoded.copy(body);
	return body;
}

/** Sends several chunks, splitting a UTF-8 character when one is present. */
async function* chunks(body) {
	const marker = body.indexOf('🧩');
	const cut = marker === -1 ? Math.floor(body.length / 2) : marker + 1;
	yield body.subarray(0, cut);
	yield body.subarray(cut);
}

/** Exercises either normal Content-Length framing or a request without a declared length. */
async function post(origin, path, cookie, body, expected, { chunked = false, headers = {} } = {}) {
	let reply;
	try {
		reply = await fetch(origin + path, {
			method: 'POST',
			headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json', ...headers },
			body: chunked ? chunks(body) : body,
			...(chunked ? { duplex: 'half' } : {}),
			signal: AbortSignal.timeout(12_000),
		});
	} catch (error) {
		throw new Error('POST ' + path + ' failed before receiving its response.', { cause: error });
	}
	const payload = await reply.json();
	assert.equal(reply.status, expected, path + ': ' + JSON.stringify(payload).slice(0, 220));
	return payload;
}

/** Offers a length through HTTP's continue handshake and checks rejection before sending bytes. */
async function refuseDeclared(origin, path, cookie, length) {
	const upload = httpRequest(origin + path, {
		method: 'POST', agent: false, signal: AbortSignal.timeout(12_000),
		headers: {
			Origin: origin, ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json',
			'Content-Length': String(length), Expect: '100-continue',
		},
	});
	try {
		const response = once(upload, 'response');
		upload.flushHeaders();
		const [reply] = await response;
		const chunks = [];
		for await (const chunk of reply) chunks.push(chunk);
		assert.equal(reply.statusCode, 413, path);
		assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { message: 'Payload too large.' });
	} finally {
		upload.destroy();
	}
}

/** Confirms that counted overflow has the same public error and no body echo. */
async function refuseChunked(origin, path, cookie, body) {
	assert.deepEqual(await post(origin, path, cookie, body, 413, { chunked: true }), { message: 'Payload too large.' });
}

/** Verifies the default, tighter route limits, large workspace JSON and independent binary uploads. */
export async function verifyNotesBodyLimits(origin, source, owner, other) {
	const { note, bufferedDefaultBytes, importBytes, preferencesBytes, workspaceFileBytes } = fixture;
	const notePath = '/api/notes';
	const before = (await request(origin, notePath, 200, { cookie: owner })).data.notes.length;
	const exact = await post(origin, notePath, owner, jsonBytes(note, bufferedDefaultBytes), 201);
	assert.equal(exact.note.title, note.title);
	assert.equal(exact.note.body, note.body);
	await refuseChunked(origin, notePath, owner, jsonBytes(note, bufferedDefaultBytes + 1));
	const imported = { title: note.title, url: source + '/text' };
	const importPath = notePath + '/import';
	const accepted = await post(origin, importPath, owner, jsonBytes(imported, importBytes), 201, { chunked: true });
	assert.equal(accepted.note.title, note.title);
	await refuseDeclared(origin, importPath, owner, importBytes + 1);
	await refuseChunked(origin, importPath, owner, jsonBytes(imported, importBytes + 1));
	assert.equal((await request(origin, notePath, 200, { cookie: owner })).data.notes.length, before + 2);
	await request(origin, notePath + '/' + accepted.note.id, 404, { cookie: other });

	const preferences = '/api/account/preferences';
	await post(origin, preferences, owner, jsonBytes({ noteView: 'grid' }, preferencesBytes), 200);
	await refuseChunked(origin, preferences, owner, jsonBytes({ noteView: 'list' }, preferencesBytes + 1));
	assert.deepEqual((await request(origin, preferences, 200, { cookie: owner })).data, { preferences: { noteView: 'grid' } });

	const { data: { workspace } } = await request(origin, '/api/note-workspaces', 201, {
		method: 'POST', cookie: owner, body: { name: 'Body budget workspace' },
	});
	const files = '/api/note-workspaces/' + workspace.id + '/files';
	const fileInput = { path: 'readme.txt', content: note.title };
	const { file } = await post(origin, files, owner, jsonBytes(fileInput, workspaceFileBytes), 201, { chunked: true });
	const revisions = files + '/' + file.id + '/versions';
	await refuseDeclared(origin, revisions, undefined, workspaceFileBytes + 1);
	assert.deepEqual(await post(origin, files, undefined, Buffer.from('{'), 400, { chunked: true }), { message: 'Invalid request.' });
	assert.deepEqual(await post(origin, revisions, owner, Buffer.from('{"content":'), 400, { chunked: true }), { message: 'Invalid request.' });
	const { data: { files: listed } } = await request(origin, files, 200, { cookie: owner });
	assert.equal(listed.length, 1);
	assert.equal(listed[0].version, file.version);
	await request(origin, files, 404, { cookie: other });

	const attachments = notePath + '/' + exact.note.id + '/attachments';
	const headers = { 'Content-Type': 'application/octet-stream', 'X-Filename': 'request-bytes.bin' };
	const { attachment } = await post(origin, attachments, owner, Buffer.alloc(attachmentBytes, 65), 201, { chunked: true, headers });
	assert.equal(attachment.size, attachmentBytes);
	await post(origin, attachments, owner, Buffer.alloc(attachmentBytes + 1, 66), 413, { chunked: true, headers });
	const { data: { attachments: stored } } = await request(origin, attachments, 200, { cookie: owner });
	assert.deepEqual(stored.map(item => item.id), [attachment.id]);
}
