import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { s3ListPage, startLoopbackS3 } from './loopback-s3.mjs';
import { verifyLocalCopyPermissions } from './verify-local-copy-permissions.mjs';
import { deletion, observeS3Deletion } from './verify-s3-deletion.mjs';
import { observeS3Reads, verifyRemoteStorageReads, verifyStorageReads } from './verify-storage-reads.mjs';
import { assertListingRows, listingFixture, listingMetadataPage, listingRow, prepareLocalListing, verifyStorageListings } from './storage-listing-fixture.mjs';
import { consoleValue, reportCompatibilityCase, terminal } from './notes-process-fixture.mjs';

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: { packaged: { type: 'boolean' }, notes: { type: 'boolean' }, 'go-notes': { type: 'string' }, 'rust-notes': { type: 'string' } },
});
const [go, rust] = positionals;
const packaged = options.packaged;
const caseId = options.notes ? 'data.s3-files.v1' : undefined;
const nativeBinaries = options['go-notes'] || options['rust-notes']
	? { go: options['go-notes'], rust: options['rust-notes'] }
	: undefined;
assert.ok(positionals.length === 2 && (!nativeBinaries || (options.notes && nativeBinaries.go && nativeBinaries.rust)),
	'Pass the Go and Rust paths. With --notes, optionally pass both --go-notes and --rust-notes executables.');
const contractDir = fileURLToPath(new URL('.', import.meta.url));
const goContracts = packaged ? resolve(go, 'framework-preview/contracts') : contractDir;
const rustContracts = packaged ? resolve(rust, 'framework-preview/contracts') : contractDir;
if (packaged) {
	for (const file of ['storage-s3-v2.json', 'notes-local-storage-v1.json', 'storage-s3-multipart-v1.json', 'storage-paths-v1.json', 'storage-s3-delete-v1.json', 'storage-reads-v1.json', 'storage-listings-v1.json']) {
		const path = 'fixtures/' + file;
		const expected = await readFile(resolve(contractDir, path), 'utf8');
		for (const directory of [goContracts, rustContracts]) {
			assert.equal(await readFile(resolve(directory, path), 'utf8'), expected);
		}
	}
}
const fixture = JSON.parse(await readFile(new URL('fixtures/storage-s3-v2.json', import.meta.url), 'utf8'));
const local = JSON.parse(await readFile(new URL('fixtures/notes-local-storage-v1.json', import.meta.url), 'utf8'));
const multipart = JSON.parse(await readFile(new URL('fixtures/storage-s3-multipart-v1.json', import.meta.url), 'utf8'));
const paths = JSON.parse(await readFile(new URL('fixtures/storage-paths-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 2);
assert.equal(paths.version, 1);
const { bucket, prefix, source, companion, nested, directoryMarker, previous, content, contentType, modified, copies, moves, publicBase, publicURL } = fixture;
const marker = prefix + '/' + directoryMarker;
const legacyKey = prefix + '/' + paths.legacy;
const responses = new Map([...copies, ...moves].map(operation => [prefix + '/' + operation.destination, operation]));
const copyRequests = [];
const rejectedUploads = new Map(multipart.failures.map(({ path, fault }) => [prefix + '/' + path, fault]));
const multipartSize = multipart.segments.reduce((size, segment) => size + segment.size, 0);
let sourceDeletes = 0;
let continuedListings = 0;
const deletes = observeS3Deletion(prefix);
const reads = observeS3Reads(prefix);

const provider = await startLoopbackS3({
	bucket, prefix, maxBytes: multipart.budgetBytes, list: listPage, copy: copyOutcome,
	multipartFailure: refuseMultipart,
	objectFailure: function objectFailure(request) {
		assert.ok(!request.key.startsWith(prefix + '/' + listingFixture.folder + '/'),
			'Listing must use provider summaries without requesting objects.');
		return deletes.objectFailure(request);
	},
	objectRead: reads.objectRead,
	onDelete: key => { if (key === prefix + '/' + source) sourceDeletes += 1; },
});

try {
	const endpoint = provider.config.endpoint;
	const disks = JSON.stringify({ remote: { ...provider.config, url: publicBase } });
	provider.objects.set(marker, Buffer.alloc(0));
	provider.objects.set(legacyKey, Buffer.from(paths.legacyPayload));
	reportCompatibilityCase(caseId, 'TypeScript', 'started');
	const api = await loadLocalStorage();
	await exercise(api.Storage, disks);
	const disk = new api.Storage({ environment: { DB3_STORAGE_DISKS: disks } }).disk('remote');
	await verifyStorageListings(disk, 's3');
	await verifyStorageReads(disk, api);
	await verifyRemoteStorageReads(disk, api);
	await reads.verify();
	deletes.seed(provider);
	await exerciseDeletion(disk);
	deletes.verify(provider);
	provider.objects.delete(legacyKey);
	checkedCleanup('TypeScript');
	reportCompatibilityCase(caseId, 'Go', 'started');
	const env = { ...process.env, DB3_SHARED_S3_TEST_ENDPOINT: endpoint, DB3_STORAGE_DISKS: disks };
	const goEnv = { ...env, GOWORK: 'off', DB3_CONTRACTS_DIR: goContracts };
	const goCommand = packaged ? 'sh' : 'go';
	const goWrapper = packaged ? ['scripts/go.sh'] : [];
	await native('Go local', goCommand, [...goWrapper, 'test', '-mod=readonly', '-count=1', '-run', '^TestNamedLocalDiskOperations$', '-v',
		packaged ? 'github.com/db3ai/framework-go/storage' : './storage'], resolve(go), goEnv);
	provider.objects.set(marker, Buffer.alloc(0));
	provider.objects.set(legacyKey, Buffer.from(paths.legacyPayload));
	const goS3 = packaged ? ['github.com/db3ai/framework-go/storage/s3'] : [];
	const goS3Directory = resolve(go, packaged ? '.' : 'storage/s3');
	const s3Wrapper = [...goWrapper, ...(packaged && existsSync(resolve(go, 'examples/notes-s3/go.mod')) ? ['-C', 'examples/notes-s3'] : [])];
	await native('Go', goCommand, [...s3Wrapper, 'test', '-mod=readonly', '-count=1', '-run', '^TestSharedS3(Multipart)?Storage$', '-v', ...goS3], goS3Directory, goEnv);
	await reads.verify();
	deletes.seed(provider);
	await native('Go', goCommand, [...s3Wrapper, 'test', '-mod=readonly', '-count=1', '-run', '^TestSharedS3DeleteStorage$', '-v', ...goS3], goS3Directory, goEnv);
	deletes.verify(provider, true);
	checkedCleanup('Go');
	provider.objects.set(marker, Buffer.alloc(0));
	provider.objects.set(legacyKey, Buffer.from(paths.legacyPayload));
	reportCompatibilityCase(caseId, 'Rust', 'started');
	const rustArgs = ['test', '--locked', '-p', packaged ? 'db3-demo' : 'db3-app', '--no-default-features',
		'--features', 's3-storage', '--test', 'storage_disks', '--', '--include-ignored'];
	const rustEnv = { ...env, DB3_CONTRACTS_DIR: rustContracts };
	await native('Rust', 'cargo', [...rustArgs, '--skip', 's3_delete_result'], resolve(rust), rustEnv);
	await reads.verify();
	deletes.seed(provider);
	await native('Rust', 'cargo', [...rustArgs, 's3_delete_result'], resolve(rust), rustEnv);
	deletes.verify(provider);
	checkedCleanup('Rust');
	if (options.notes) {
		const { withNotesBilling } = await import('./notes-billing-fixture.mjs');
		await withNotesBilling(go, rust, async context => {
			await verifyNotesListings(context, disks);
			reportCompatibilityCase(caseId, context.edition.name, 'passed');
		}, { goExample: 'notes-s3', rustFeatures: ['s3-storage'], nativeBinaries });
	}
} finally {
	await provider.close();
}

/** Checks the same missing and present metadata through the trusted Notes console. */
async function verifyNotesListings({ edition, env, root }, remoteDisks) {
	const archive = resolve(root, edition.name, 'listing-archive');
	await prepareLocalListing(archive);
	const settings = {
		...env,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB3_STORAGE_DISKS: JSON.stringify({ ...JSON.parse(remoteDisks), archive: { driver: 'local', root: archive } }),
		DB3_DEMO_AI_MODE: 'simulated',
		DB3_NOTES_DISK: 'local',
		DB3_NOTES_CACHE_STORE: 'memory',
		DB3_NOTES_QUEUE_URL: '',
	};
	await terminal(edition, settings, async evaluate => {
		for (const [name, provider] of [['archive', 'local'], ['remote', 's3']]) {
			for (const deep of [false, true]) {
				const input = JSON.stringify({ disk: name, path: listingFixture.folder, deep });
				if (edition.name === 'TypeScript') {
					const code = '(({disk,path,deep}) => app().storage.disk(disk).list(path,{deep}).toArray(false))(' + input + ')';
					const entries = await consoleValue(evaluate, code);
					assertListingRows(entries.map(listingRow), provider, deep);
				} else {
					const results = await consoleValue(evaluate, "app().call('storage:list', " + input + ')');
					assert.equal(results.truncated, false);
					assertListingRows(results.entries, provider, deep);
				}
			}
		}
	});
	console.log(edition.name + ' Notes console verified listing metadata on local and S3 disks.');
}

/** Exercises the pinned TypeScript disk for every successful or refused delete. */
async function exerciseDeletion(disk) {
	for (const { path, attempts } of deletion.cases) {
		for (const { result } of attempts) {
			if (result === null) await assert.rejects(() => disk.delete(path), path);
			else assert.equal(await disk.delete(path), result, path);
		}
	}
}

/** Confirms local-only consumers can import App and use Storage without resolving the S3 packages. */
async function loadLocalStorage() {
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			assert.ok(!/^(@aws-sdk\/client-s3|@flystorage\/aws-s3)(\/|$)/.test(specifier),
				'Local storage resolved an S3 provider.');
			return next(specifier, context);
		},
	});
	const directory = await mkdtemp(resolve(tmpdir(), 'db3-local-disk-'));
	try {
		await import('@db3.ai/app');
		const api = await import('@db3.ai/app/storage');
		await exerciseLocal(api, directory);
		return api;
	} finally {
		hooks.deregister();
		await rm(directory, { recursive: true, force: true });
	}
}

/** Reopens an existing export through a named local disk and publishes a replacement. */
async function exerciseLocal(api, directory) {
	const archive = resolve(directory, 'archives');
	const options = { environment: {}, default: 'local', disks: {
		local: { driver: 'local', root: resolve(directory, 'default') },
		[local.disk]: { driver: 'local', root: archive, url: local.deliveryBase },
	} };
	const storage = new api.Storage(options);
	const disk = storage.disk(local.disk);
	await storage.put('default.txt', 'default disk');
	await disk.put(local.staged, local.payload);
	await disk.put(local.retained, local.previousPayload);
	const timestamp = new Date(local.modified);
	await utimes(resolve(archive, local.staged), timestamp, timestamp);
	assert.equal(await storage.exists(local.staged), false);
	assert.equal(await disk.size(local.staged), Buffer.byteLength(local.payload));
	assert.equal((await disk.lastModified(local.staged)).toISOString(), local.modified);
	assert.equal(await disk.mimeType(local.staged), 'application/json');
	assert.deepEqual((await disk.list(local.folder).toArray()).map(listEntry), [
		[local.retained, false], [local.folder + '/staging', true],
	]);
	assert.ok((await disk.list(local.folder, { deep: true }).toArray()).some(entry => entry.path === local.staged));
	await assert.rejects(() => disk.move(local.missing, local.retained));
	assert.equal(await disk.readToString(local.retained), local.previousPayload);
	await disk.copy(local.staged, local.mirror);
	assert.equal(await disk.readToString(local.staged), local.payload);
	await disk.move(local.staged, local.published);
	assert.equal(await disk.exists(local.staged), false);
	const reopened = new api.Storage(options).disk(local.disk);
	assert.equal(await reopened.readToString(local.published), local.payload);
	assert.equal(await reopened.readToString(local.mirror), local.payload);
	await verifyLocalCopyPermissions(archive, local, {
		copy: (from, to) => reopened.copy(from, to),
		move: (from, to) => reopened.move(from, to),
	});
	const legacyExists = process.platform !== 'win32';
	if (legacyExists) {
		await mkdir(resolve(archive, paths.folder), { recursive: true });
		await writeFile(resolve(archive, paths.legacy), paths.legacyPayload);
	}
	await exercisePortableKeys(reopened, legacyExists);
	await verifyStorageReads(reopened, api);
	await verifyLocalReadRelease(reopened);
	await prepareLocalListing(archive);
	await verifyStorageListings(reopened, 'local');
	console.log('TypeScript named local disk contract passed');
}

/** Confirms ending a local read early closes the underlying file descriptor. */
async function verifyLocalReadRelease(disk) {
	const path = 'read-release-sparse.bin';
	const file = await open(disk.path(path), 'wx');
	try { await file.truncate(16 << 20); }
	finally { await file.close(); }
	try {
		const stream = await disk.read(path);
		const closed = once(stream, 'close');
		try {
			const [chunk] = await once(stream, 'data');
			assert.ok(chunk.length > 0 && chunk.length < (16 << 20));
			assert.ok(Number.isInteger(stream.fd));
		} finally {
			stream.destroy();
			await closed;
		}
		assert.equal(stream.fd, null);
		assert.equal(stream.readableEnded, false);
	} finally {
		await disk.delete(path);
	}
}

/** Uses aliases through the real disk and checks the resulting provider identities. */
async function exercisePortableKeys(disk, legacyExists) {
	await disk.write(paths.aliases[0], paths.payload);
	for (const path of paths.aliases) {
		assert.equal(await disk.readToString(path), paths.payload);
		assert.equal(await disk.size(path), Buffer.byteLength(paths.payload));
		assert.equal(new URL(await disk.url(path)).href, new URL(await disk.url(paths.file)).href);
	}
	assert.equal(await disk.readToString(paths.file), paths.payload);
	const files = (await disk.list(paths.directoryAlias).toArray()).map(entry => entry.path).sort();
	assert.deepEqual(files, (legacyExists ? [paths.file, paths.legacy] : [paths.file]).sort());
	await disk.copy(paths.aliases[0], paths.copyAlias);
	await disk.move(paths.copyAlias, paths.moveAlias);
	assert.equal(await disk.exists(paths.copy), false);
	assert.equal(await disk.readToString(paths.moved), paths.payload);
	assert.equal(await disk.delete(paths.moveAlias), true);
	assert.equal(await disk.delete(paths.aliases[2]), true);
	for (const path of [...paths.invalid, paths.legacy]) await assert.rejects(() => disk.write(path, 'refused'), path);
	if (legacyExists) await assert.rejects(() => disk.readStream(paths.legacy));
}

/** Compares file and directory identities using disk-relative names. */
function listEntry(entry) {
	return [entry.path.replace(/\/$/, ''), entry.isDirectory];
}

/** Runs the shared scenario through the real TypeScript disk exposed by the framework. */
async function exercise(Storage, disks) {
	const storage = new Storage({ environment: { DB3_STORAGE_DISKS: disks } });
	const disk = storage.disk('remote');
	const original = Buffer.from(content);
	await disk.put(source, original);
	assert.deepEqual(await disk.get(source), original);
	assert.equal(await disk.size(source), original.length);
	assert.equal(await disk.mimeType(source), contentType);
	assert.equal((await disk.lastModified(source)).toISOString(), modified);
	assert.equal(await disk.url(source), publicURL);
	await disk.put(companion, previous);
	await disk.put(nested, previous);
	for await (const entry of disk.list('incoming/', { deep: true })) {
		assert.deepEqual(listEntry(entry), [directoryMarker.slice(0, -1), true]);
		break;
	}
	assert.deepEqual((await disk.list('incoming/').toArray()).map(listEntry), [
		[directoryMarker.slice(0, -1), true], [companion, false], [source, false], ['incoming/sub', true],
	]);
	const listing = await disk.list('incoming', { deep: true }).toArray();
	assert.deepEqual(listing.map(listEntry), [[directoryMarker.slice(0, -1), true], [companion, false], [source, false], [nested, false]]);
	const listed = listing.find(entry => entry.path === source);
	assert.equal(listed.size, original.length);
	assert.equal(listed.lastModified.toISOString(), modified);
	await disk.delete(companion);
	await disk.delete(nested);
	await assert.rejects(() => disk.readStream('../outside'));
	for (const { destination, ok } of copies) {
		await disk.put(destination, previous);
		if (ok) {
			await disk.copy(source, destination);
			assert.deepEqual(await disk.get(destination), original);
			assert.equal(await disk.mimeType(destination), contentType);
		} else {
			await assert.rejects(() => disk.copy(source, destination));
			assert.equal(await disk.readToString(destination), previous);
		}
		assert.deepEqual(await disk.get(source), original);
		await disk.delete(destination);
	}
	for (const { destination, ok } of moves) {
		await disk.put(destination, previous);
		if (ok) {
			await disk.move(source, destination);
			assert.equal(await disk.exists(source), false);
			assert.deepEqual(await disk.get(destination), original);
		} else {
			await assert.rejects(() => disk.move(source, destination), 'An unconfirmed copy cannot delete the source.');
			assert.deepEqual(await disk.get(source), original);
			assert.equal((await disk.get(destination)).toString(), previous);
		}
		await disk.delete(destination);
	}
	await exerciseMultipart(disk);
	await exercisePortableKeys(disk, true);
}

/** Verifies real stream upload, exact bytes, cleanup and preservation of the previous object. */
async function exerciseMultipart(disk) {
	const blocks = multipart.segments.map(segment => Buffer.alloc(segment.size, segment.byte));
	const original = Buffer.concat(blocks);
	await disk.writeStream(multipart.success, Readable.from(blocks), { mimeType: 'application/octet-stream' });
	assert.deepEqual(await disk.get(multipart.success), original);
	await disk.delete(multipart.success);
	for (const { path, fault } of multipart.failures) {
		/** Throws from the underlying source after an initial multipart chunk is available. */
		async function* stream() {
			yield* blocks;
			if (fault === 'source') throw new Error('fixture input interrupted');
		}
		await disk.put(path, multipart.previous);
		await assert.rejects(disk.writeStream(path, Readable.from(stream()), { mimeType: 'application/octet-stream' }));
		assert.equal((await disk.get(path)).toString(), multipart.previous);
		await disk.delete(path);
	}
}

/** Verifies actual provider state and resets the counters for the next runtime. */
function checkedCleanup(edition) {
	assert.equal(sourceDeletes, 1, edition + ' should retire the source only after success.');
	assert.equal(continuedListings, 1, edition + ' should continue only the listing consumed to completion.');
	assert.deepEqual([...new Set(copyRequests.map(({ key }) => key))], [...responses.keys()], edition + ' should use the provider copy.');
	for (const [key, operation] of responses) {
		const requests = copyRequests.filter(request => request.key === key);
		if (operation.ok) assert.equal(requests.length, 1, key + ' was already confirmed by the provider.');
		if (edition === 'Rust' && copies.includes(operation)) {
			assert.ok(requests.every(request => request.precondition), key + ' requires the observed source version.');
		}
	}
	assert.equal(provider.objects.get(marker)?.length, 0, 'The pre-existing directory marker must survive file operations.');
	provider.objects.delete(marker);
	assert.equal(provider.objects.size, 0, edition + ' left fixture objects behind.');
	assert.equal(provider.multipart.uploads.size, 0, edition + ' left staged multipart data behind.');
	assert.deepEqual(provider.multipart.aborted.toSorted(), [...rejectedUploads.keys()].sort(), edition + ' must abort every rejected multipart write.');
	assert.equal(provider.multipart.completed.length, 1);
	const { key, sizes } = provider.multipart.completed[0];
	assert.equal(key, prefix + '/' + multipart.success);
	assert.ok(sizes.length > 1 && sizes.reduce((size, part) => size + part, 0) === multipartSize);
	provider.multipart.aborted.length = 0;
	provider.multipart.completed.length = 0;
	sourceDeletes = 0;
	continuedListings = 0;
	copyRequests.length = 0;
	process.stdout.write(edition + ' S3 storage contract passed\n');
}

/** Emits deterministic provider failures after a real upload has been started. */
function refuseMultipart({ phase, key, number }) {
	const fault = rejectedUploads.get(key);
	const refusal = '<Error><Code>InvalidPart</Code><Message>Fixture rejected the part.</Message></Error>';
	if (phase === 'part' && number === 2 && fault === 'part') return { status: 400, body: refusal };
	if (phase === 'complete' && fault === 'completion-error') return { status: 200, body: refusal };
	if (phase === 'complete' && fault === 'missing-etag') return { status: 200, body: '<CompleteMultipartUploadResult/>' };
}

/** Invokes a native test while keeping this process available to serve its S3 requests. */
async function native(name, command, args, cwd, env) {
	const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
	const completed = once(child, 'close');
	const timer = setTimeout(() => child.kill('SIGTERM'), 180_000);
	timer.unref();
	try {
		const [code, signal] = await completed;
		assert.equal(code, 0, name + ' storage contract failed: ' + (signal ?? code));
	} finally {
		clearTimeout(timer);
	}
}

/** Returns a bounded listing page for the candidate's requested prefix and continuation. */
function listPage(search, files) {
	const metadataPage = listingMetadataPage(bucket, prefix, search);
	if (metadataPage !== undefined) return metadataPage;
	const filter = search.get('prefix') ?? '';
	assert.ok(filter.startsWith(prefix + '/'), 'Listing must stay within the configured prefix.');
	const objects = [...files].filter(([key]) => key.startsWith(filter)).sort(([a], [b]) => a.localeCompare(b));
	if (search.get('delimiter') === '/') {
		const directories = new Set();
		const immediate = objects.filter(([key]) => {
			const slash = key.indexOf('/', filter.length);
			if (slash === -1 || slash === key.length - 1) return true;
			directories.add(key.slice(0, slash + 1));
			return false;
		});
		return s3ListPage(bucket, filter, immediate, undefined, [...directories]);
	}
	const token = search.get('continuation-token');
	assert.ok(token === null || token === 'fixture-second-page');
	if (token) continuedListings += 1;
	const hasNext = !token && objects.length > 1;
	const page = token ? objects.slice(1) : objects.slice(0, 1);
	return s3ListPage(bucket, filter, page, hasNext ? 'fixture-second-page' : undefined);
}

/** Reports a controlled copy acknowledgement and records the actual source precondition. */
function copyOutcome(from, key, precondition) {
	if (key === prefix + '/' + paths.copy || key === prefix + '/' + paths.moved) {
		const expected = key.endsWith('/copy.json') ? paths.file : paths.copy;
		assert.equal(from, bucket + '/' + prefix + '/' + expected, 'Aliases must use the canonical provider key.');
		return copies.find(operation => operation.ok);
	}
	assert.equal(from, bucket + '/' + prefix + '/' + source, 'Copy source must be scoped and encoded.');
	const outcome = responses.get(key);
	assert.ok(outcome);
	copyRequests.push({ key, precondition });
	return outcome;
}
