import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { availablePort, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
const images = extra[0] === '--images';
assert.ok(go && rust && (extra.length === 0 || extra.length === 1 && images),
	'Pass the Go and Rust source checkouts, optionally with --images.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-route-tools-v1.json', import.meta.url), 'utf8'));
const inputs = JSON.parse(await readFile(new URL('fixtures/notes-route-inputs-v1.json', import.meta.url), 'utf8'));
const download = JSON.parse(await readFile(new URL('fixtures/notes-route-download-v1.json', import.meta.url), 'utf8'));
const upload = JSON.parse(await readFile(new URL('fixtures/notes-route-upload-v1.json', import.meta.url), 'utf8'));
const accounts = JSON.parse(await readFile(new URL('fixtures/notes-realtime-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
assert.equal(inputs.version, 1);
assert.equal(download.version, 1);
assert.equal(upload.version, 1);
const directory = '/api/note-workspaces';
const memo = '/api/apps/' + fixture.appId + '/workspaces/';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};
let baseline;

/** Reads the documented route and tool surfaces through a real installed Notes host. */
async function exercise({ edition, env, root }) {
	const port = await availablePort();
	let origin = 'http://127.0.0.1:' + port;
	const settings = {
		...env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin, DB3_DEMO_PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated',
		DB3_DEMO_DATA_ROOT: resolve(root, edition.name), DB3_NOTES_FILES: resolve(root, edition.name, 'files'),
		DB3_NOTES_MCP_WORKSPACE: '', DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_REALTIME_URL: '', QUEUE_WORKER: 'false',
	};
	prepare(edition.name + ' Workspace Notes installation', edition.command,
		[...edition.prefix, 'apps:install', fixture.appId], edition.cwd, settings);
	const host = { ...edition, ...roles[edition.name] };
	let exchanges = '';
	let stop;
	try {
		stop = await start({ ...host, env: settings });
		const dormant = await request(origin, fixture.specPath, 200);
		assert.equal(dormant.data.paths[memo + '{organization}/memo'].get['x-db3-tool'], undefined);
		const { cookie: owner } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.owner });
		const { cookie: stranger } = await request(origin, '/api/register', 201, { method: 'POST', body: accounts.other });
		const workspace = await createWorkspace(origin, owner, fixture.workspace);
		const sibling = await createWorkspace(origin, owner, fixture.sibling);
		await request(origin, memo + workspace + '/memo', 404, { cookie: owner });
		for (const id of [workspace, sibling]) {
			await request(origin, directory + '/' + id + '/plugin', 200, { cookie: owner, method: 'PUT', body: { active: true } });
		}
		await request(origin, directory + '/' + sibling + '/memo', 200, { cookie: owner, method: 'PUT', body: { text: fixture.siblingText } });
		const previous = stop;
		stop = undefined;
		assert.equal((await previous()).code, 0);
		const replacementPort = await availablePort();
		origin = 'http://127.0.0.1:' + replacementPort;
		stop = await start({
			...host, env: { ...settings, APP_ORIGIN: origin, PORT: String(replacementPort), DB3_DEMO_PORT: String(replacementPort),
				DB3_NOTES_MCP_WORKSPACE: workspace, NODE_ENV: 'development',
				PLATFORM_LOG_LEVEL: 'info', PLATFORM_LOG_FORMAT: 'json', PLATFORM_LOG_DEVTOOLS: '0' },
			/** Captures the owned web process's exchange logs for the privacy assertion. */
			onOutput(output) { exchanges += output; },
		}).catch(error => { throw new Error(edition.name + ' Notes did not restart for tool access.', { cause: error }); });

		const { data: spec } = await request(origin, fixture.specPath, 200);
		const reference = await fetch(origin + fixture.referencePath, { signal: AbortSignal.timeout(10_000) });
		assert.equal(reference.status, 200);
		assert.match(reference.headers.get('content-type'), /^text\/markdown/);
		const markdown = await reference.text();
		const path = memo + '{organization}/memo';
		assert.equal(spec.paths[path].get['x-db3-risk'], 'private');
		assert.equal(spec.paths[path].put['x-db3-risk'], 'change');
		assert.equal(spec.paths[path].get['x-db3-tool'], fixture.tools[0]);
		assert.equal(spec.paths[path].put['x-db3-tool'], fixture.tools[1]);
		const filePath = memo + '{organization}/files/{file}';
		assert.equal(spec.paths[filePath].get['x-db3-risk'], 'private');
		assert.equal(spec.paths[filePath].get['x-db3-tool'], undefined);
		assert.ok(markdown.includes('`GET ' + filePath + '`'));
		const uploadOperation = spec.paths[memo + '{organization}/files'].post;
		assert.equal(uploadOperation['x-db3-risk'], 'change');
		assert.equal(uploadOperation['x-db3-tool'], undefined);
		assert.deepEqual(uploadOperation['x-db3-upload'], { accept: upload.accept, maxBytes: upload.maxBytes });
		assert.equal(spec.paths[filePath].get['x-db3-upload'], undefined);
		assert.deepEqual(uploadOperation.responses['201'], { description: 'Done' });
		assert.deepEqual(uploadOperation.parameters.find(parameter => parameter.in === 'header'), {
			name: 'x-file-name', in: 'header', required: true, schema: { type: 'string' },
			description: 'File name, URI-encoded; its extension decides the kind.',
		});
		assert.deepEqual(uploadOperation.requestBody, {
			required: true, description: 'One file of at most ' + upload.maxBytes + ' bytes: ' + upload.accept,
			content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
		});
		const diskBase = memo + '{organization}/storage/';
		const diskWrite = spec.paths[diskBase + 'file'].post;
		assert.deepEqual(diskWrite['x-db3-upload'], { accept: '', maxBytes: upload.maxBytes });
		assert.equal(diskWrite.requestBody.description, `One file of at most ${upload.maxBytes} bytes: any kind`);
		const { maxBytes, maxBytesByType } = spec.paths[diskBase + 'import'].post['x-db3-upload'];
		assert.deepEqual({ maxBytes, maxBytesByType }, upload.diskImportPolicy);
		assert.ok(markdown.includes('`PUT ' + path + '`'));
		const bearer = 'Bearer ' + sessionToken(owner);
		const visitor = 'Bearer ' + sessionToken(stranger);
		const initialized = await rpc(origin, 'initialize', { protocolVersion: fixture.protocolVersions[1] }, 200, { bearer });
		assert.equal(initialized.result.protocolVersion, fixture.protocolVersions[1]);
		const fallback = await rpc(origin, 'initialize', { protocolVersion: 'unsupported' }, 200, { bearer });
		assert.equal(fallback.result.protocolVersion, fixture.protocolVersions[0]);
		const { result: { tools } } = await rpc(origin, 'tools/list', {}, 200, { bearer });
		assert.deepEqual(tools.map(tool => tool.name), fixture.tools);
		for (const tool of tools) assert.ok(!Object.hasOwn(tool.inputSchema.properties, 'organization'));
		if (edition.name === 'TypeScript') baseline = { spec, markdown, tools };
		else assert.deepEqual({ spec, markdown, tools }, baseline, edition.name + ' published a different route or tool contract.');

		assert.equal((await rpc(origin, 'tools/list', {}, 401, { cookie: owner })).error.code, -32001);
		assert.equal((await rpc(origin, 'tools/list', {}, 403, { bearer: visitor })).error.code, -32001);
		assert.equal((await rpc(origin, 'tools/list', {}, 403, { bearer, requestOrigin: 'https://foreign.example.test' })).error.code, -32600);
		await rpc(origin, 'notifications/initialized', {}, 202, { bearer, notification: true });
		const unsupported = await fetch(origin + fixture.mcpPath, { signal: AbortSignal.timeout(10_000) });
		assert.equal(unsupported.status, 405);
		assert.equal(unsupported.headers.get('allow'), 'POST');

		const canonical = memo + workspace + '/memo';
		await request(origin, canonical, 401);
		await request(origin, canonical, 404, { cookie: stranger });
		await request(origin, canonical, 400, { method: 'PUT', cookie: owner, body: { text: 42 } });
		await request(origin, canonical, 400, { method: 'PUT', cookie: owner, body: { Text: fixture.httpText } });
		const fileBody = await fetch(origin + canonical, {
			method: 'PUT', headers: { Origin: origin, Cookie: owner, 'Content-Type': 'application/octet-stream' },
			body: JSON.stringify({ text: fixture.httpText }), signal: AbortSignal.timeout(10_000),
		}).catch(error => { throw new Error(edition.name + ' did not return an HTTP reply for a non-JSON memo write.', { cause: error }); });
		assert.equal(fileBody.status, 400);
		const initial = await request(origin, canonical, 200, { method: 'PUT', cookie: owner, body: { text: fixture.httpText } });
		assert.deepEqual(initial.data, { text: fixture.httpText });
		const first = await rpc(origin, 'tools/call', { name: 'memo', arguments: { organization: sibling } }, 200, { bearer });
		assert.deepEqual(JSON.parse(first.result.content[0].text), { text: fixture.httpText });
		await verifyRouteInputs(origin, canonical, owner, bearer);
		const written = await rpc(origin, 'tools/call', {
			name: 'put_memo', arguments: { organization: sibling, reason: 'Record the review', body: { text: fixture.toolText } },
		}, 200, { bearer });
		assert.deepEqual(JSON.parse(written.result.content[0].text), { text: fixture.toolText });
		assert.deepEqual((await request(origin, directory + '/' + workspace + '/memo', 200, { cookie: owner })).data, { text: fixture.toolText });
		assert.deepEqual((await request(origin, memo + sibling + '/memo', 200, { cookie: owner })).data, { text: fixture.siblingText });
		await verifyRouteDownloads(origin, workspace, sibling, owner, stranger);
		await verifyRouteUploads(origin, workspace, owner, stranger, settings.DB3_NOTES_FILES);
		await request(origin, directory + '/' + workspace + '/plugin', 200, { cookie: owner, method: 'PUT', body: { active: false } });
		await request(origin, canonical + '?limit=0', 404, { cookie: owner });
		const disabled = await rpc(origin, 'tools/call', { name: 'memo', arguments: { query: { limit: '0' } } }, 200, { bearer });
		assert.equal(disabled.result.isError, true);
		assert.equal(disabled.result.content[0].text, 'App is unavailable.');
		const finalHost = stop;
		stop = undefined;
		assert.equal((await finalHost()).code, 0);
		assert.ok(exchanges.includes(fixture.mcpPath), 'Tool request metadata should appear in the web log.');
		assert.ok(!exchanges.includes(fixture.httpText) && !exchanges.includes(fixture.toolText)
			&& !inputs.storedMemo.split('\n').some(line => exchanges.includes(line))
			&& !exchanges.includes(download.first.trimEnd().split('\n')[1])
			&& !exchanges.includes(download.latest.trimEnd().split('\n')[1])
			&& !exchanges.includes(upload.first.trimEnd().split('\n')[1])
			&& !exchanges.includes(sessionToken(owner)), 'Workspace content and bearer credentials must stay out of web logs.');
		console.log(edition.name + ' Notes matched its route reference, input validation, uploads, downloads and scoped MCP behavior.');
	} finally {
		if (stop) assert.equal((await stop()).code, 0);
	}
}

/** Sends a file-body request without converting it to JSON or opening a browser. */
async function postUpload(origin, target, status, { cookie, filename, contentType = 'application/octet-stream', body }) {
	const headers = { Origin: origin, 'Content-Type': contentType };
	if (cookie) headers.Cookie = cookie;
	if (filename !== undefined) headers['X-File-Name'] = filename;
	const response = await fetch(origin + target, {
		method: 'POST', headers, body, signal: AbortSignal.timeout(12_000),
	}).catch(cause => { throw new Error(`Upload ${filename ?? 'without a name'} expected HTTP ${status}.`, { cause }); });
	const data = await response.json();
	assert.equal(response.status, status, JSON.stringify(data));
	return data;
}

/** Inspects only the fixture's private disk for files surviving a rejected stream. */
async function storedFiles(root) {
	return (await readdir(root, { recursive: true, withFileTypes: true }))
		.filter(entry => entry.isFile()).map(entry => resolve(entry.parentPath, entry.name)).sort();
}

/** Verifies authorization, streaming validation, failed-write cleanup and atomic name allocation. */
async function verifyRouteUploads(origin, workspace, cookie, stranger, disk) {
	const target = memo + workspace + '/files';
	const editedFiles = directory + '/' + workspace + '/files';
	const plugin = directory + '/' + workspace + '/plugin';
	const body = Buffer.from(upload.first);
	const filename = upload.encodedName;
	const before = await storedFiles(disk);
	await postUpload(origin, target, 401, { filename, body });
	assert.equal((await postUpload(origin, target, 404, { cookie: stranger, filename: '%ZZ', body })).message, 'Workspace not found.');
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: false } });
	await postUpload(origin, target, 404, { cookie, filename, body });
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: true } });

	const validPrefix = Buffer.from('# A valid prefix before rejected text\n');
	const invalid = [
		{ body, message: 'Send the file name in x-file-name.' },
		{ body, filename: '%ZZ', message: 'Send the file name in x-file-name.' },
		{ body: '{}', filename, contentType: 'application/json', message: 'Send the file as application/octet-stream.' },
		{ body, filename: 'file.bin', message: 'Attach a Markdown, text, PDF, PNG file.' },
		{ body, filename: 'file.pdf', message: 'file.pdf is not a PDF file.' },
		{ body: Buffer.concat([validPrefix, Buffer.from([0])]), filename: 'null.txt', message: 'null.txt is not a text file.' },
		{ body: Buffer.concat([validPrefix, Buffer.from([0xff])]), filename: 'invalid.txt', message: 'invalid.txt is not UTF-8 text.' },
		{ body: Buffer.concat([validPrefix, Buffer.from([0xe2, 0x82])]), filename: 'truncated.txt', message: 'truncated.txt is not UTF-8 text.' },
		{ body: Buffer.alloc(upload.maxBytes + 1, 'a'), filename: 'large.txt', message: 'large.txt is larger than 1 MB.' },
	];
	for (const { message, ...input } of invalid) {
		assert.equal((await postUpload(origin, target, 400, { cookie, ...input })).message, message);
	}
	assert.deepEqual(await storedFiles(disk), before, 'A refused upload retained bytes on disk.');

	const { file } = await postUpload(origin, target, 201, { cookie, filename, body });
	assert.equal(file.name, upload.name);
	assert.equal(file.path, upload.folder + '/' + upload.name);
	assert.equal(file.mimeType, 'text/markdown');
	assert.equal(file.size, body.byteLength);
	const competing = await Promise.all(upload.repeat.map(content =>
		postUpload(origin, target, 201, { cookie, filename, body: Buffer.from(content) })));
	assert.deepEqual(competing.map(result => result.file.path).sort(), [
		upload.folder + '/Résumé + review-2.md',
		upload.folder + '/Résumé + review-3.md',
	]);
	assert.equal(new Set([file.id, ...competing.map(result => result.file.id)]).size, 3);
	const own = await fetch(origin + target + '/' + file.id, {
		headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000),
	});
	assert.equal(own.status, 200);
	assert.deepEqual(Buffer.from(await own.arrayBuffer()), body);
	const byVersion = (await request(origin, target + '/' + file.version + '?about', 200, { cookie })).data;
	assert.equal(byVersion.id, file.id);
	assert.equal(byVersion.version, file.version);
	const list = (await request(origin, editedFiles, 200, { cookie })).data.files;
	assert.ok(list.some(item => item.id === file.id && item.version === file.version && item.path === file.path));
	const unicodeName = upload.unicodeStem.repeat(upload.unicodeLength) + '.md';
	const unicode = await postUpload(origin, target, 201, { cookie, filename: encodeURIComponent(unicodeName), body });
	assert.equal(unicode.file.path, upload.folder + '/' + unicodeName);
	const pdfBytes = Buffer.from('%PDF-1.7\n% Synthetic Notes upload\n%%EOF\n');
	const pdf = await postUpload(origin, target, 201, { cookie, filename: 'review.pdf', body: pdfBytes });
	assert.equal(pdf.file.mimeType, 'application/pdf');
	const storedPdf = await fetch(origin + target + '/' + pdf.file.version, {
		headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000),
	});
	assert.equal(storedPdf.status, 200);
	assert.equal(storedPdf.headers.get('content-type'), 'application/pdf');
	assert.deepEqual(Buffer.from(await storedPdf.arrayBuffer()), pdfBytes);
	if (images) await verifyReconstructedUpload(origin, target, cookie);
}

/** Reconstructs a real PNG upload and verifies the stored copy omits the source metadata. */
async function verifyReconstructedUpload(origin, target, cookie) {
	const { png } = JSON.parse(await readFile(new URL('fixtures/notes-generation-v1.json', import.meta.url), 'utf8'));
	const source = Buffer.from(png, 'base64');
	const metadata = Buffer.from('Comment\0' + upload.pngMetadata);
	const chunk = Buffer.alloc(metadata.length + 12);
	chunk.writeUInt32BE(metadata.length);
	chunk.write('tEXt', 4);
	metadata.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	const body = Buffer.concat([source.subarray(0, -12), chunk, source.subarray(-12)]);
	const { file } = await postUpload(origin, target, 201, { cookie, filename: 'review.png', body });
	const reply = await fetch(origin + target + '/' + file.version, {
		headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000),
	});
	assert.equal(reply.status, 200);
	assert.equal(reply.headers.get('content-type'), 'image/png');
	const stored = Buffer.from(await reply.arrayBuffer());
	assert.deepEqual(stored.subarray(0, 8), source.subarray(0, 8));
	assert.equal(stored.length, file.size);
	assert.equal(stored.includes(upload.pngMetadata), false);
}

/** Checks the native response body and protective headers for one private file stream. */
async function readRouteFile(origin, path, cookie, text, mode, cache, document = false) {
	const reply = await fetch(origin + path, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(12_000) });
	assert.equal(reply.status, 200);
	const headers = reply.headers;
	assert.equal(headers.get('content-type'), (document ? 'text/html' : download.mimeType) + '; charset=utf-8');
	assert.equal(headers.get('content-disposition'), mode + "; filename*=UTF-8''" + (document ? 'summary.html' : download.encodedName));
	assert.equal(headers.get('cache-control'), cache);
	assert.equal(headers.get('x-content-type-options'), 'nosniff');
	assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
	assert.equal(headers.get('cross-origin-resource-policy'), 'same-origin');
	const policy = headers.get('content-security-policy');
	if (document) {
		assert.match(policy, /^sandbox\b/);
		assert.doesNotMatch(policy, /\ballow-same-origin\b/);
		assert.match(policy, /(?:^|; )form-action 'none'/);
		assert.match(policy, /(?:^|; )frame-ancestors 'self'/);
	} else {
		assert.equal(policy, "default-src 'none'; frame-ancestors 'self'; sandbox");
	}
	assert.equal(headers.get('content-length'), String(Buffer.byteLength(text)));
	assert.deepEqual(Buffer.from(await reply.arrayBuffer()), Buffer.from(text));
}

/** Uses the app's file editor and described route against the same stored revisions. */
async function verifyRouteDownloads(origin, workspace, sibling, cookie, stranger) {
	const collection = directory + '/' + workspace + '/files';
	const stable = memo + workspace + '/files/';
	const { data: { file: first } } = await request(origin, collection, 201, {
		method: 'POST', cookie, body: { path: download.path, content: download.first },
	});
	const { data: { file: latest } } = await request(origin, collection, 200, {
		method: 'POST', cookie, body: { path: download.path, content: download.latest },
	});
	assert.equal(latest.id, first.id);
	assert.notEqual(latest.version, first.version);
	await request(origin, stable + latest.id, 401);
	await request(origin, stable + latest.id, 404, { cookie: stranger });
	assert.equal((await request(origin, stable + 'invalid', 400, { cookie })).data.message, download.invalidMessage);
	const { data: missing } = await request(origin, memo + sibling + '/files/' + latest.id, 404, { cookie });
	assert.equal(missing.message, download.missingMessage);

	await readRouteFile(origin, stable + latest.id, cookie, download.latest, 'inline', 'private, no-cache');
	await readRouteFile(origin, stable + first.version + '?download=0', cookie, download.first, 'attachment', 'private, max-age=31536000, immutable');
	const { data: { file: document } } = await request(origin, collection, 201, {
		method: 'POST', cookie, body: { path: download.document.path, content: download.document.body },
	});
	await readRouteFile(origin, stable + document.id, cookie, download.document.body, 'inline', 'private, no-cache', true);
	for (const [id, selected, bytes] of [[latest.id, latest.version, download.latest], [first.version, first.version, download.first]]) {
		const { data } = await request(origin, stable + id + '?about=0&download', 200, { cookie });
		assert.deepEqual(Object.keys(data).sort(), ['id', 'mimeType', 'name', 'size', 'version', 'versions']);
		assert.equal(data.id, latest.id);
		assert.equal(data.name, download.path.split('/').at(-1));
		assert.equal(data.mimeType, download.mimeType);
		assert.equal(data.size, Buffer.byteLength(bytes));
		assert.equal(data.version, selected);
		assert.deepEqual(data.versions.map(entry => entry.id), [latest.version, first.version].sort().reverse());
		for (const version of data.versions) {
			assert.deepEqual(Object.keys(version).sort(), ['conversation', 'createdAt', 'id', 'run']);
			assert.equal(version.conversation, null);
			assert.equal(version.run, null);
			assert.equal(new Date(version.createdAt).toISOString(), version.createdAt);
		}
	}
	const plugin = directory + '/' + workspace + '/plugin';
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: false } });
	await request(origin, stable + latest.id, 404, { cookie });
	await request(origin, plugin, 200, { method: 'PUT', cookie, body: { active: true } });
	await readRouteFile(origin, stable + latest.id, cookie, download.latest, 'inline', 'private, no-cache');
	await request(origin, collection + '/' + latest.id, 204, { method: 'DELETE', cookie });
	for (const id of [latest.id, first.version]) {
		assert.equal((await request(origin, stable + id, 404, { cookie })).data.message, download.missingMessage);
	}
}

/** Encodes query values as HTTP strings while preserving repeated arguments. */
function queryString(query) {
	const entries = Object.entries(query).flatMap(([name, value]) =>
		Array.isArray(value) ? value.map(item => [name, item]) : [[name, value]]);
	return '?' + new URLSearchParams(entries).toString();
}

/** Runs each accepted or refused input through the same HTTP and MCP action and compares its public result. */
async function verifyRouteInputs(origin, canonical, cookie, bearer) {
	const saved = await request(origin, canonical, 200, { method: 'PUT', cookie, body: { text: inputs.memo } });
	assert.deepEqual(saved.data, { text: inputs.memo });
	assert.deepEqual((await request(origin, canonical + '?limit=1&unexpected=a;b', 200, { cookie })).data,
		{ text: inputs.windows[0].text });
	for (const { query, text } of inputs.windows) {
		assert.deepEqual((await request(origin, canonical + queryString(query), 200, { cookie })).data, { text });
		const answer = await rpc(origin, 'tools/call', { name: 'memo', arguments: { query } }, 200, { bearer });
		assert.deepEqual(JSON.parse(answer.result.content[0].text), { text });
	}
	for (const { query, message } of inputs.invalidQueries) {
		assert.equal((await request(origin, canonical + queryString(query), 400, { cookie })).data.message, message);
		const answer = await rpc(origin, 'tools/call', { name: 'memo', arguments: { query } }, 200, { bearer });
		assert.equal(answer.result.isError, true);
		assert.equal(answer.result.content[0].text, message);
	}
	const oversized = inputs.oversizedBody;
	const invalidBodies = [...inputs.invalidBodies,
		{ arguments: { body: { text: oversized.character.repeat(oversized.count) } }, message: oversized.message }];
	for (const { arguments: args, message } of invalidBodies) {
		if (Object.hasOwn(args, 'body')) {
			assert.equal((await request(origin, canonical, 400, { method: 'PUT', cookie, body: args.body })).data.message, message);
		}
		const answer = await rpc(origin, 'tools/call', { name: 'put_memo', arguments: args }, 200, { bearer });
		assert.equal(answer.result.isError, true);
		assert.equal(answer.result.content[0].text, message);
	}
	assert.deepEqual((await request(origin, canonical, 200, { cookie })).data, { text: inputs.storedMemo });
}

/** Creates a real workspace under a synthetic authenticated account. */
async function createWorkspace(origin, cookie, name) {
	const { data } = await request(origin, directory, 201, { method: 'POST', cookie, body: { name } });
	return data.workspace.id;
}

/** Unwraps only the owned fixture's opaque sign-in receipt. */
function sessionToken(cookie) {
	assert.ok(cookie);
	return decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
}

/** Sends one stateless tool request with the fixture's explicit authorization choice. */
async function rpc(origin, method, params, status, { bearer, cookie, requestOrigin, notification } = {}) {
	const headers = { 'Content-Type': 'application/json' };
	if (bearer) headers.Authorization = bearer;
	if (cookie) headers.Cookie = cookie;
	if (requestOrigin) headers.Origin = requestOrigin;
	const body = { jsonrpc: '2.0', method, params, ...(notification ? {} : { id: 1 }) };
	const response = await fetch(origin + fixture.mcpPath, {
		method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(12_000),
	});
	const text = await response.text();
	assert.equal(response.status, status, method + ' ' + text);
	if (status === 401) assert.equal(response.headers.get('www-authenticate'), 'Bearer');
	return text ? JSON.parse(text) : null;
}

await withNotesDatabase(go, rust, context => verifyCompatibilityCase('requests.api-description.v1', context.edition.name,
	() => exercise(context)), { rustFeatures: images ? ['image-processing'] : [] });
