import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix, resolve, sep } from 'node:path';
import { createConnection } from 'mysql2/promise';
import sharp from 'sharp';
import { startLoopbackS3 } from './loopback-s3.mjs';
import { availablePort, consoleValue, prepare, preparedNativeNotes, request, start, terminal, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { deletion, observeS3Deletion } from './verify-s3-deletion.mjs';

const [go, rust, ...binaries] = process.argv.slice(2);
assert.ok(go && rust && (binaries.length === 0 || binaries.length === 2),
	'Supply the Go and Rust project paths and, optionally, both S3-enabled Notes executables.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mariadb:', 'mysql:'].includes(database.protocol) && database.hostname === '127.0.0.1',
	'Use disposable loopback MariaDB.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-image-variants-v1.json', import.meta.url), 'utf8'));
const png = Buffer.from(fixture.png, 'base64');
const width = 2048;
const height = 1536;
const multipart = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
	.png({ compressionLevel: 0 }).toBuffer();
const maximum = 16 << 20;

/** Builds or selects the S3-enabled Notes launchers for the same tests used with packaged consumers. */
async function notesEditions(root) {
	const prepared = binaries.length ? { go: resolve(binaries[0]), rust: resolve(binaries[1]) } : preparedNativeNotes();
	const goCommand = prepared?.go ?? resolve(root, 'db3-notes-s3');
	const rustCommand = prepared?.rust ?? resolve(root, 'db3-demo');
	if (!prepared) {
		prepare('Go Notes S3 build', 'go', ['build', '-mod=readonly', '-o', goCommand, '.'],
			resolve(go, 'examples/notes-s3'), { ...process.env, GOWORK: 'off' });
		prepare('Rust Notes S3 build', 'cargo', ['build', '--locked', '-p', 'db3-demo', '--features', 's3-storage'], resolve(rust));
		await copyFile(resolve(rust, process.env.CARGO_TARGET_DIR || 'target', 'debug', 'db3-demo'), rustCommand);
	}
	const typescript = typescriptNotesProject();
	return [
		{ name: 'TypeScript', ...typescript, args: ['--import', 'tsx', 'server/index.ts'],
			ready: 'DB3 API ready.', migration: [...typescript.prefix, 'db:migrate'] },
		{ name: 'Go', cwd: resolve(go), command: goCommand, prefix: [], args: ['-role=web'],
			ready: 'db3 Go Notes ready at', migration: ['-migrate'] },
		{ name: 'Rust', cwd: resolve(rust), command: rustCommand, prefix: [], args: ['--web'],
			ready: 'db3 Rust demo ready at', migration: ['--migrate'] },
	];
}

/** Retires test exports through Notes' trusted console on the configured remote disk. */
async function retireExports(edition, env, provider, deletes) {
	deletes.seed(provider);
	await terminal(edition, env, async evaluate => {
		await evaluate(edition.name === 'TypeScript'
			? 'const retireExport = path => app().storage.disk("uploads").delete(path)'
			: 'const retireExport = path => app().call("storage:delete", { disk: "uploads", path })');
		for (const { path, attempts } of deletion.cases) {
			for (const { result } of attempts) {
				const outcome = await consoleValue(evaluate,
					'Promise.resolve().then(() => retireExport(' + JSON.stringify(path) + ')).then(value => ({value}), () => ({refused:true}))');
				assert.deepEqual(outcome, result === null ? { refused: true } : { value: result }, edition.name + ' ' + path);
			}
		}
	});
	deletes.verify(provider);
	console.log(edition.name + ' Notes verified confirmed and refused named S3 deletion');
}

/** Registers a fixture viewer and returns the session required by Notes mutations. */
async function viewer(origin, name) {
	const { cookie } = await request(origin, '/api/register', 201, {
		method: 'POST', body: { name, email: name + '@example.test', password: 'fixture-password-123' },
	});
	assert.ok(cookie);
	return cookie;
}

/** Uploads through the real canonical image handler with an optional session. */
async function postImage(origin, path, status, { cookie, type = 'image/png', body = png } = {}) {
	const reply = await fetch(origin + path, {
		method: 'POST', body, signal: AbortSignal.timeout(55_000),
		headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': type, 'X-Filename': 'scan.png' },
	});
	const data = await reply.json();
	assert.equal(reply.status, status, path + ' ' + JSON.stringify(data));
	return { attachment: data.attachment, location: reply.headers.get('location') };
}

/** Checks the media delivery headers and consumes the complete anonymous raster. */
async function publicBytes(origin, location) {
	const reply = await fetch(origin + location, { signal: AbortSignal.timeout(15_000) });
	assert.equal(reply.status, 200, location);
	assert.equal(reply.headers.get('content-type'), 'image/png');
	assert.equal(reply.headers.get('cache-control'), 'no-store');
	assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
	const bytes = Buffer.from(await reply.arrayBuffer());
	assert.equal(Number(reply.headers.get('content-length')), bytes.length);
	return bytes;
}

/** Finds the real object by its immutable identity and confirms provider-level visibility. */
async function savedObject(provider, directory, id, isPublic, expected) {
	if (provider) {
		const key = [...provider.objects.keys()].find(key => key.split('/').includes(id));
		assert.ok(key, 'The file must use the configured bucket.');
		const metadata = provider.metadata.get(key);
		assert.equal(metadata.acl, isPublic ? 'public-read' : 'private');
		assert.equal(metadata.contentType, 'image/png');
		const url = provider.config.endpoint + '/' + provider.config.bucket + '/' + key.split('/').map(encodeURIComponent).join('/');
		const reply = await fetch(url, { signal: AbortSignal.timeout(15_000) });
		assert.equal(reply.status, isPublic ? 200 : 403);
		const bytes = Buffer.from(await reply.arrayBuffer());
		if (isPublic) assert.deepEqual(bytes, expected);
		return key;
	}
	const files = await readdir(directory, { recursive: true, withFileTypes: true });
	const entry = files.find(entry => entry.isFile() && resolve(entry.parentPath, entry.name).split(sep).includes(id));
	assert.ok(entry, 'The file must use the configured local disk.');
	const path = resolve(entry.parentPath, entry.name);
	if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, isPublic ? 0o644 : 0o600);
	if (expected) assert.deepEqual(await readFile(path), expected);
	return path;
}

/** Recreates a pre-upgrade media row and physical key in this fixture's isolated disk. */
async function retainRustLegacyFile(admin, schema, provider, directory, file, saved) {
	const [[{ path }]] = await admin.query('SELECT path FROM ??.db3_media_files WHERE id=?', [schema, file]);
	const retained = posix.join(posix.dirname(path), 'old?scan.png');
	let key;
	let bytes;
	if (provider) {
		key = provider.config.prefix + '/' + retained;
		bytes = provider.objects.get(saved);
		provider.objects.set(key, bytes);
		provider.metadata.set(key, provider.metadata.get(saved));
		provider.objects.delete(saved);
		provider.metadata.delete(saved);
	} else {
		key = resolve(directory, retained);
		await rename(saved, key);
		bytes = await readFile(key);
	}
	assert.ok(bytes);
	await admin.query('UPDATE ??.db3_media_files SET path=? WHERE id=?', [schema, retained, file]);
	return { key, bytes };
}

/** Tests deliberate publication, access isolation and retirement across a change of write disk. */
async function exercise(edition, admin, root, driver) {
	const schema = 'notes_visibility_' + randomBytes(6).toString('hex');
	const directory = resolve(root, schema);
	const uploads = resolve(directory, 'uploads');
	const local = resolve(directory, 'local');
	const spool = resolve(directory, 'spool');
	await Promise.all([uploads, local, spool].map(path => mkdir(path, { recursive: true })));
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port || 3306})/${schema}?parseTime=true`;
	await admin.query('CREATE DATABASE ??', [schema]);
	let provider;
	let stop;
	const deletes = observeS3Deletion('images');
	try {
		if (driver === 's3') provider = await startLoopbackS3({
			bucket: 'notes-visibility', prefix: 'images', maxBytes: maximum, publicReads: true,
			objectFailure: deletes.objectFailure,
		});
		const disks = { uploads: provider?.config ?? { driver: 'local', root: uploads } };
		const env = {
			...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
			APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.href,
			DB3_DATABASE_DSN: dsn, DB3_DEMO_DATABASE_URL: db.href, DB3_DEMO_PORT: String(port), DB3_DEMO_DATA_ROOT: directory,
			DB3_NOTES_FILES: local, DB3_NOTES_DISK: 'uploads', DB3_STORAGE_DISKS: JSON.stringify(disks),
			DB3_NOTES_S3_SPOOL: spool, DB3_NOTES_ATTACHMENT_MAX_BYTES: String(maximum),
			DB3_DEMO_AI_MODE: 'simulated', DB3_AI_API_KEY: '', OPENAI_API_KEY: '', AI_PROVIDER_CHAIN: '',
			STRIPE_SECRET_KEY: '', DB3_NOTES_STRIPE_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '',
			QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '',
			DB3_NOTES_CACHE_STORE: 'memory', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '',
			DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_WORKFLOW_WEBHOOKS: '',
			DB3_NOTES_WEB_PUSH: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_RECOVERY_PROVIDER: '',
			DB3_NOTES_HTTP_ERROR_BOUNDARY: '', APPS_MANAGE_ONLINE: '',
		};
		delete env.DB3_NOTES_FLOW_FILE;
		prepare(edition.name + ' Notes migrate', edition.command, edition.migration, edition.cwd, env);
		if (provider) await retireExports(edition, env, provider, deletes);
		stop = await start({ ...edition, env });
		const owner = await viewer(origin, 'owner');
		const other = await viewer(origin, 'other');
		const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
		const { data: { note: foreign } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: other, body: fixture.note });
		const attachments = `/api/notes/${note.id}/attachments`;
		const images = `/api/notes/${note.id}/public-images`;
		await postImage(origin, images, 401);
		await postImage(origin, images, 404, { cookie: other });
		await postImage(origin, images, 415, { cookie: owner, type: 'application/octet-stream' });
		await postImage(origin, images, 422, { cookie: owner, body: png.subarray(0, 24) });
		const { attachment: privateFile, location: privateLocation } = await postImage(origin, attachments + '/image', 201, { cookie: owner });
		assert.equal(privateLocation, null);
		await request(origin, images + '/' + privateFile.id, 404);
		const privateKey = await savedObject(provider, uploads, privateFile.id, false);

		const published = [];
		for (const body of provider ? [png, multipart] : [png]) {
			const { attachment, location } = await postImage(origin, images, 201, { cookie: owner, body });
			assert.equal(location, images + '/' + attachment.id);
			const bytes = await publicBytes(origin, location);
			assert.equal(bytes.length, attachment.size);
			const key = await savedObject(provider, uploads, attachment.id, true, bytes);
			await request(origin, `/api/notes/${foreign.id}/public-images/${attachment.id}`, 404);
			await request(origin, attachments + '/' + attachment.id, 401);
			if (body === multipart) assert.ok(provider.multipart.completed.some(upload => upload.key === key && upload.sizes.length >= 2));
			published.push({ attachment, location, key, bytes });
		}

		assert.equal((await stop()).code, 0);
		stop = undefined;
		const legacy = edition.name === 'Rust' && (provider || process.platform !== 'win32')
			? await retainRustLegacyFile(admin, schema, provider, uploads, privateFile.id, privateKey)
			: null;
		stop = await start({ ...edition, env: { ...env, DB3_NOTES_DISK: 'local' } });
		await request(origin, images + '/' + privateFile.id, 404);
		const original = await fetch(origin + attachments + '/' + privateFile.id, {
			headers: { Cookie: owner }, signal: AbortSignal.timeout(15_000),
		});
		assert.equal(original.status, 200);
		const downloaded = Buffer.from(await original.arrayBuffer());
		assert.equal(downloaded.byteLength, privateFile.size);
		if (legacy) assert.deepEqual(downloaded, legacy.bytes);
		await request(origin, attachments + '/' + privateFile.id, 204, { method: 'DELETE', cookie: owner });
		const retired = legacy?.key ?? privateKey;
		if (provider) assert.equal(provider.objects.has(retired), false);
		else await assert.rejects(stat(retired), { code: 'ENOENT' });
		if (legacy) console.log(`Rust Notes read and retired a retained legacy key on ${driver}.`);
		for (const { attachment, location, key, bytes } of published) {
			assert.deepEqual(await publicBytes(origin, location), bytes);
			await request(origin, attachments + '/' + attachment.id, 204, { method: 'DELETE', cookie: owner });
			await request(origin, location, 404);
			if (provider) assert.equal(provider.objects.has(key), false);
			else await assert.rejects(stat(key), { code: 'ENOENT' });
		}
		console.log(`${edition.name} Notes verified private and public media on ${driver} across restart and retirement.`);
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); }
		finally {
			try { await provider?.close(); }
			finally { await admin.query('DROP DATABASE ??', [schema]); }
		}
	}
}

const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-media-visibility-'));
let admin;
try {
	process.umask(0o022);
	admin = await createConnection(database.href.replace(/^mariadb:/, 'mysql:'));
	for (const edition of await notesEditions(root)) {
		await verifyCompatibilityCase('data.managed-upload-visibility.v1', edition.name, async () => {
			for (const driver of ['local', 's3']) await exercise(edition, admin, root, driver);
		});
	}
} finally {
	try { await admin?.end(); }
	finally { await rm(root, { recursive: true, force: true }); }
}
