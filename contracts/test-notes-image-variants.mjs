import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { createConnection } from 'mysql2/promise';
import sharp from 'sharp';
import { availablePort, notesWebRoles, prepare, preparedNativeNotes, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout, 'Supply the Go and Rust checkouts.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mariadb:', 'mysql:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable loopback MariaDB.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-image-variants-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const png = Buffer.from(fixture.png, 'base64');
const jpeg = Buffer.from(fixture.jpeg, 'base64');
const gif = Buffer.from(fixture.gif, 'base64');
const avif = Buffer.from(fixture.avif, 'base64');
const animatedWebP = Buffer.from(fixture.animatedWebP, 'base64');
const suffix = Buffer.from('notes-fixture-suffix');
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-image-variants-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
let admin;

/** Creates an ordinary signed-in Notes viewer before reading any storage-backed asset. */
async function register(origin, email) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name: 'Preview fixture', email, password: 'fixture-password-123' },
	});
	assert.ok(cookie);
	return cookie;
}

/** Sends real upload bytes through the normal private attachment API. */
async function upload(origin, note, cookie, name, type, bytes) {
	const result = await postAttachment(origin, `/api/notes/${note}/attachments`, cookie, name, type, bytes, 201);
	return result.attachment.id;
}

/** Posts a binary attachment and verifies admission before returning metadata. */
async function postAttachment(origin, path, cookie, name, type, bytes, expected) {
	const response = await fetch(origin + path, {
		method: 'POST', body: bytes,
		headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': type, 'X-Filename': name },
		signal: AbortSignal.timeout(30_000),
	});
	const result = await response.json();
	assert.equal(response.status, expected, `${name} ${JSON.stringify(result)}`);
	return result;
}

/** Reads the response asset and verifies its private delivery headers when successful. */
async function getImage(origin, path, cookie, expected, mimeType) {
	const response = await fetch(origin + path, {
		headers: cookie ? { Cookie: cookie } : {},
		signal: AbortSignal.timeout(15_000),
	});
	const bytes = Buffer.from(await response.arrayBuffer());
	assert.equal(response.status, expected, `${path}: ${expected === 200 && response.status !== 200 ? bytes.toString() : response.status}`);
	if (expected === 200) {
		assert.equal(response.headers.get('content-type'), mimeType);
		assert.equal(response.headers.get('cache-control'), 'private, no-store');
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
	}
	return bytes;
}

/** Checks codec, pixel dimensions and absence of EXIF in a responsive result. */
async function verifyWebP(bytes, size) {
	const metadata = await sharp(bytes).metadata();
	assert.equal(metadata.format, 'webp');
	assert.deepEqual([metadata.width, metadata.height], size);
	assert.equal(metadata.orientation, undefined);
	const chunks = [];
	for (let offset = 12; offset + 8 <= bytes.length;) {
		chunks.push(bytes.toString('ascii', offset, offset + 4));
		const size = bytes.readUInt32LE(offset + 4);
		offset += 8 + size + (size % 2);
	}
	assert.ok(chunks.includes('VP8 '), 'Expected a quality-controlled WebP image.');
}

/** Verifies clean encodes, durable admission, AVIF previews and animated WebP frame preservation. */
async function verifyCanonical(origin, files, owner, outsider, source, stillWebP) {
	const endpoint = files + '/image';
	const before = await request(origin, files, 200, { cookie: owner });
	const beforeFiles = (await readdir(source, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
	await postAttachment(origin, endpoint, undefined, 'anonymous.png', 'image/png', png, 401);
	await postAttachment(origin, endpoint, outsider, 'outsider.png', 'image/png', png, 404);
	await postAttachment(origin, endpoint, owner, 'unsupported.txt', 'text/plain', Buffer.from('plain'), 415);
	await postAttachment(origin, endpoint, owner, 'empty.png', 'image/png', Buffer.alloc(0), 400);
	await postAttachment(origin, endpoint, owner, 'oversized.png', 'image/png', Buffer.alloc(8193), 413);
	await postAttachment(origin, endpoint, owner, 'wrong.jpg', 'image/jpeg', png, 422);
	await postAttachment(origin, endpoint, owner, 'corrupt.png', 'image/png', png.subarray(0, 24), 422);
	assert.deepEqual((await request(origin, files, 200, { cookie: owner })).data, before.data);
	assert.deepEqual((await readdir(source, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()), beforeFiles);

	const added = [];
	/** Reads the exact stored bytes after the owner completes reconstruction. */
	async function reconstruct(name, type, bytes) {
		const { attachment } = await postAttachment(origin, endpoint, owner, name, type, bytes, 201);
		assert.equal(attachment.mimeType, type);
		const path = `${files}/${attachment.id}`;
		added.push(path);
		const result = await getImage(origin, path, owner, 200, 'application/octet-stream');
		assert.equal(attachment.size, result.length);
		assert.ok(!result.includes(suffix));
		return { path, result };
	}
	const upright = await sharp((await reconstruct('upright.jpg', 'image/jpeg', Buffer.concat([jpeg, suffix]))).result).metadata();
	assert.deepEqual([upright.format, upright.width, upright.height, upright.orientation, upright.exif], ['jpeg', 16, 32, undefined, undefined]);
	const canonicalPNG = await sharp((await reconstruct('clean.png', 'image/png', png)).result).metadata();
	assert.deepEqual([canonicalPNG.format, canonicalPNG.width, canonicalPNG.height], ['png', ...fixture.originalSize]);
	await verifyWebP((await reconstruct('still.webp', 'image/webp', stillWebP)).result, fixture.preview.size);
	const canonicalGIF = await sharp((await reconstruct('clean.gif', 'image/gif', gif)).result, { animated: true }).metadata();
	assert.deepEqual([canonicalGIF.format, canonicalGIF.pages, canonicalGIF.delay], ['gif', 2, [100, 200]]);

	const canonicalAVIF = await reconstruct('clean.avif', 'image/avif', avif);
	const avifMetadata = await sharp(canonicalAVIF.result).metadata();
	assert.deepEqual([avifMetadata.compression, avifMetadata.width, avifMetadata.height, avifMetadata.hasAlpha], ['av1', ...fixture.originalSize, true]);
	const avifPreview = await getImage(origin, `${canonicalAVIF.path}/image?w=${fixture.rounded.width}`, owner, 200, 'image/webp');
	await verifyWebP(avifPreview, fixture.rounded.size);
	const previewPixels = await sharp(avifPreview).ensureAlpha().raw().toBuffer();
	assert.equal(previewPixels[3], 0);
	assert.equal(previewPixels[4 * fixture.rounded.width - 1], 255);

	const animated = await reconstruct('clean.webp', 'image/webp', Buffer.concat([animatedWebP, suffix]));
	const frames = sharp(animated.result, { animated: true });
	const meta = await frames.metadata();
	assert.deepEqual([meta.format, meta.width, meta.pageHeight, meta.pages, meta.loop, meta.delay, meta.hasAlpha], ['webp', 4, 4, 2, 3, [120, 240], true]);
	assert.equal(animated.result.readUInt32LE(4) + 8, animated.result.length);
	const pixels = await frames.ensureAlpha().raw().toBuffer();
	assert.equal(pixels[3], 0);
	assert.equal(pixels[67], 0);
	assert.ok(pixels[28] > pixels[30] && pixels[92] < pixels[94], 'Animation should preserve each frame in order.');
	await verifyWebP(await getImage(origin, `${animated.path}/image?w=3`, owner, 200, 'image/webp'), [3, 3]);
	for (const path of added) await request(origin, path, 204, { method: 'DELETE', cookie: owner });
	assert.deepEqual((await request(origin, files, 200, { cookie: owner })).data, before.data);
}

/** Lists only stored objects on the isolated upload disk, including deeply nested keys. */
async function storedObjects(disk) {
	const entries = await readdir(disk, { recursive: true, withFileTypes: true });
	return entries.filter(entry => entry.isFile()).map(entry => resolve(entry.parentPath, entry.name)).sort();
}

/** Refuses a placement after reconstruction and verifies that its staged bytes and rows are retired. */
async function verifyPlacementRollback({ edition, schema, origin, files, tree, owner, disk }) {
	const [itemsTable, filesTable] = {
		TypeScript: ['media_items', 'media_files'],
		Go: ['db3_go_media_items', 'db3_go_media_files'],
		Rust: ['db3_media_items', 'db3_media_files'],
	}[edition.name];
	const [[before]] = await admin.query('SELECT COUNT(*) AS files FROM ??.??', [schema, filesTable]);
	const objects = await storedObjects(disk);
	await admin.query(`CREATE TRIGGER ??.refuse_fixture_image BEFORE INSERT ON ??.?? FOR EACH ROW
		BEGIN
			IF NEW.file_id IS NOT NULL THEN
				SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture rejected image placement';
			END IF;
		END`, [schema, schema, itemsTable]);
	try {
		await postAttachment(origin, files + '/image', owner, 'refused.png', 'image/png', png, 500);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_fixture_image', [schema]);
	}
	assert.deepEqual((await request(origin, files, 200, { cookie: owner })).data, { attachments: [] });
	assert.deepEqual((await request(origin, tree, 200, { cookie: owner })).data, { items: [] });
	const [[after]] = await admin.query('SELECT COUNT(*) AS files FROM ??.??', [schema, filesTable]);
	assert.deepEqual(after, before, 'A rejected placement must release its staged metadata.');
	assert.deepEqual(await storedObjects(disk), objects, 'A rejected placement must release its bytes.');
}

/** Confirms a definite note association failure removes its file without changing other placements. */
async function verifyAdoptionRollback({ edition, schema, origin, files, tree, owner, disk }) {
	const linksTable = { TypeScript: 'note_attachments', Go: 'db3_go_note_attachments', Rust: 'demo_note_attachments' }[edition.name];
	const objects = await storedObjects(disk);
	const previousFiles = (await request(origin, files, 200, { cookie: owner })).data;
	const previousTree = (await request(origin, tree, 200, { cookie: owner })).data;
	await admin.query(`CREATE TRIGGER ??.refuse_fixture_adoption BEFORE INSERT ON ??.?? FOR EACH ROW
		SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO=1452, MESSAGE_TEXT='fixture rejected note association'`,
	[schema, schema, linksTable]);
	try {
		await postAttachment(origin, files + '/image', owner, 'unadopted.png', 'image/png', png, 404);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_fixture_adoption', [schema]);
	}
	assert.deepEqual(await storedObjects(disk), objects);
	assert.deepEqual((await request(origin, files, 200, { cookie: owner })).data, previousFiles);
	assert.deepEqual((await request(origin, tree, 200, { cookie: owner })).data, previousTree);
}

/** Exercises canonical image placement through the real Notes route and one private tree. */
async function verifyCanonicalPlacements({ edition, schema, origin, owner, outsider, disk }) {
	const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
	const files = `/api/notes/${note.id}/attachments`;
	const tree = `/api/notes/${note.id}/attachment-tree`;
	await verifyPlacementRollback({ edition, schema, origin, files, tree, owner, disk });
	await request(origin, tree, 404, { cookie: outsider });

	const results = await Promise.all([0, 1].map(() => postAttachment(
		origin, files + '/image', owner, 'review  scan.png', 'image/png', png, 201,
	)));
	const uploaded = results.map(result => result.attachment);
	assert.ok(uploaded.every(file => file.name === 'review scan.png'));
	assert.notEqual(uploaded[0].id, uploaded[1].id);
	const { data: { items }, headers } = await request(origin, tree, 200, { cookie: owner });
	assert.match(headers.get('cache-control'), /no-store/);
	const base = items.find(item => item.type === 'root');
	assert.ok(base);
	assert.equal(items.length, 3);
	assert.deepEqual(base, { id: base.id, rootId: null, parentId: null, fileId: null,
		type: 'root', name: 'Root', path: '/', meta: null });
	const placements = items.filter(item => item.type === 'file').sort((a, b) => a.path < b.path ? -1 : 1);
	assert.deepEqual(placements.map(item => item.path), ['/review scan-2.png', '/review scan.png']);
	assert.deepEqual(placements.map(item => item.fileId).sort(), uploaded.map(file => file.id).sort());
	for (const item of placements) {
		assert.deepEqual([item.rootId, item.parentId, item.meta], [base.id, base.id, null]);
		assert.equal(item.name, item.path.slice(1));
	}
	await verifyAdoptionRollback({ edition, schema, origin, files, tree, owner, disk });
	const [retired, kept] = placements;
	await request(origin, files + '/' + retired.fileId, 204, { method: 'DELETE', cookie: owner });
	const member = files + '/' + kept.fileId;
	const bytes = await getImage(origin, member, owner, 200, 'application/octet-stream');
	const physical = (await storedObjects(disk)).find(filename => filename.split(sep).includes(kept.fileId));
	assert.ok(physical, 'Reconstructed image must use the configured named disk.');
	assert.deepEqual(await readFile(physical), bytes);
	return { tree, member, physical, bytes, items: [base, kept] };
}

/** Verifies storage isolation, cache reuse, eviction and scoped retirement across web replacement. */
async function exercise(edition) {
	const schema = 'notes_image_' + randomBytes(6).toString('hex');
	const directory = resolve(root, edition.name);
	const source = resolve(directory, 'upload-disk');
	const cache = resolve(directory, 'preview-disk');
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port || 3306})/${schema}?parseTime=true`;
	const env = {
		...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.href,
		DB3_DATABASE_DSN: dsn, DB3_DEMO_DATABASE_URL: db.href, DB3_DEMO_PORT: String(port), DB3_DEMO_DATA_ROOT: directory,
		DB3_NOTES_FILES: resolve(directory, 'local'), DB3_NOTES_DISK: 'uploads', DB3_NOTES_HTTP_ERROR_BOUNDARY: '',
		DB3_NOTES_ATTACHMENT_MAX_BYTES: '8192',
		DB3_STORAGE_DISKS: JSON.stringify({ uploads: { driver: 'local', root: source }, previews: { driver: 'local', root: cache } }),
		DB3_NOTES_IMAGE_CACHE_DISK: 'previews', DB3_NOTES_IMAGE_CACHE_PREFIX: fixture.cachePrefix,
		DB3_DEMO_AI_MODE: 'simulated', DB3_AI_API_KEY: '', OPENAI_API_KEY: '', AI_PROVIDER_CHAIN: '',
		OPENROUTER_API_KEY: '', GROQ_API_KEY: '', XAI_API_KEY: '', DEEPSEEK_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WORKSPACE_SUMMARY: '', DB3_NOTES_WEB_PUSH: '',
		DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_RECOVERY_PROVIDER: '',
		DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_MACHINE_GRANT_FILE: '', APPS_MANAGE_ONLINE: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await Promise.all([source, cache, env.DB3_NOTES_FILES].map(path => mkdir(path, { recursive: true })));
	await admin.query('CREATE DATABASE ' + schema);
	let stop;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env });
		const owner = await register(origin, 'image-owner@example.test');
		const outsider = await register(origin, 'image-outsider@example.test');
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
		const note = data.note.id;
		const files = `/api/notes/${note}/attachments`;
		const first = await upload(origin, note, owner, 'preview.png', 'image/png', png);
		const rotated = await upload(origin, note, owner, 'rotate.jpg', 'image/jpeg', jpeg);
		const animated = await upload(origin, note, owner, 'anim.gif', 'image/gif', gif);
		const unrendered = await upload(origin, note, owner, 'fallback.png', 'image/png', png);
		const wrongType = await upload(origin, note, owner, 'opaque.txt', 'application/octet-stream', Buffer.from('opaque'));
		const corrupt = await upload(origin, note, owner, 'corrupt.png', 'image/png', png.subarray(0, 24));
		assert.deepEqual((await request(origin, `/api/notes/${note}/attachment-tree`, 200, { cookie: owner })).data, { items: [] });
		const placed = await verifyCanonicalPlacements({ edition, schema, origin, owner, outsider, disk: source });
		const key = (disk, id, variant) => resolve(disk, fixture.cachePrefix, 'v1', id, variant);
		const path = `${files}/${first}/image`;
		const resizedPath = `${path}?w=${fixture.preview.width}`;
		const resizedKey = key(cache, first, `w-${fixture.preview.width}.webp`);
		await getImage(origin, resizedPath, undefined, 401);
		await getImage(origin, resizedPath, outsider, 404);
		for (const width of fixture.invalidWidths) await getImage(origin, `${path}?w=${width}`, owner, 400);
		await getImage(origin, `${files}/${wrongType}/image`, owner, 422);
		await getImage(origin, `${files}/${corrupt}/image`, owner, 502);
		const corruptDirectory = key(cache, corrupt, '.');
		assert.deepEqual(await readdir(corruptDirectory).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error)), []);

		const concurrent = await Promise.all(Array.from({ length: 4 }, () =>
			getImage(origin, resizedPath, owner, 200, 'image/webp')));
		const [resized] = concurrent;
		await verifyWebP(resized, fixture.preview.size);
		for (const result of concurrent) assert.deepEqual(result, resized);
		assert.deepEqual(await readFile(resizedKey), resized);
		const observed = await stat(resizedKey, { bigint: true });
		assert.deepEqual(await getImage(origin, resizedPath, owner, 200, 'image/webp'), resized);
		assert.equal((await stat(resizedKey, { bigint: true })).mtimeNs, observed.mtimeNs);
		await assert.rejects(stat(key(source, first, `w-${fixture.preview.width}.webp`)), { code: 'ENOENT' });
		await getImage(origin, resizedPath, outsider, 404);
		for (const { query, status, size } of fixture.widthQueries) {
			const result = await getImage(origin, `${path}?${query}`, owner, status, 'image/webp');
			if (size) await verifyWebP(result, size);
		}
		await verifyWebP(await getImage(origin, path, owner, 200, 'image/webp'), fixture.originalSize);
		await verifyWebP(await getImage(origin, `${path}?w=4096`, owner, 200, 'image/webp'), fixture.originalSize);
		await verifyWebP(await getImage(origin, `${path}?w=${fixture.rounded.width}`, owner, 200, 'image/webp'), fixture.rounded.size);
		await verifyWebP(await getImage(origin, `${files}/${rotated}/image?w=${fixture.orientation.width}`, owner, 200, 'image/webp'), fixture.orientation.size);
		assert.deepEqual(await getImage(origin, `${files}/${animated}/image?w=1`, owner, 200, 'image/gif'), gif);
		await assert.rejects(stat(key(cache, animated, 'w-1.webp')), { code: 'ENOENT' });
		await verifyCanonical(origin, files, owner, outsider, source, resized);

		await unlink(resizedKey);
		await verifyWebP(await getImage(origin, resizedPath, owner, 200, 'image/webp'), fixture.preview.size);
		assert.ok((await stat(resizedKey)).isFile());
		assert.deepEqual(await getImage(origin, `${files}/${first}`, owner, 200, 'application/octet-stream'), png);
		await request(origin, `${files}/${first}`, 204, { method: 'DELETE', cookie: owner });
		for (const variant of [`w-${fixture.preview.width}.webp`, 'original.webp', 'w-4096.webp', `w-${fixture.rounded.width}.webp`]) {
			await assert.rejects(stat(key(cache, first, variant)), { code: 'ENOENT' });
		}
		await getImage(origin, resizedPath, owner, 404);
		assert.ok((await stat(key(cache, rotated, `w-${fixture.orientation.width}.webp`))).isFile());

		// A fallback preview follows the saved upload disk after the current write default changes.
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...edition, env: { ...env, DB3_NOTES_DISK: 'local', DB3_NOTES_IMAGE_CACHE_DISK: '' } });
		assert.deepEqual((await request(origin, placed.tree, 200, { cookie: owner })).data.items, placed.items);
		assert.deepEqual(await getImage(origin, placed.member, owner, 200, 'application/octet-stream'), placed.bytes);
		await request(origin, placed.member, 204, { method: 'DELETE', cookie: owner });
		await assert.rejects(stat(placed.physical), { code: 'ENOENT' });
		assert.deepEqual((await request(origin, placed.tree, 200, { cookie: owner })).data.items, placed.items.slice(0, 1));
		const fallback = await getImage(origin, `${files}/${unrendered}/image`, owner, 200, 'image/webp');
		await verifyWebP(fallback, fixture.originalSize);
		assert.deepEqual(await readFile(key(source, unrendered, 'original.webp')), fallback);
		await request(origin, `${files}/${unrendered}`, 204, { method: 'DELETE', cookie: owner });
		await assert.rejects(stat(key(source, unrendered, 'original.webp')), { code: 'ENOENT' });
		console.log(`${edition.name} Notes verified raster reconstruction, private previews, numbered placement, rollback and disk continuity.`);
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

try {
	let binaries = preparedNativeNotes();
	if (!binaries) {
		const goBinary = resolve(root, 'db3-notes');
		const rustBinary = resolve(root, 'db3-demo');
		prepare('Go Notes build', 'go', ['build', '-mod=readonly', '-o', goBinary, './cmd/db3-notes'], go);
		prepare('Rust Notes image build', 'cargo', ['build', '--locked', '-p', 'db3-demo', '--no-default-features', '--features', 'image-avif'], rust);
		await copyFile(resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug/db3-demo'), rustBinary);
		binaries = { go: goBinary, rust: rustBinary };
	}
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of notesWebRoles(go, rust, binaries)) {
		await verifyCompatibilityCase('data.notes-image-variants.v1', edition.name, () => exercise(edition));
	}
} finally {
	try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
}
