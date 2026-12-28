import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageDisk, Storage, type StorageDiskConfig } from '@db3.ai/app/storage';

const fixture = JSON.parse(await readFile(new URL('../fixtures/storage-providers-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const root = await mkdtemp(join(tmpdir(), 'db3-ts-storage-providers-'));
const opened: string[] = [];
const storage = new Storage({
	default: fixture.default,
	disks: fixture.configured,
	environment: { DB3_STORAGE_DISKS: JSON.stringify(fixture.provided) },
});

/** Opens a real local disk using the archive driver's own directory setting. */
function open(name: string, config: StorageDiskConfig) {
	assert.ok('directory' in config && typeof config.directory === 'string');
	opened.push(config.directory);
	return new LocalStorageDisk(name, { driver: 'local', root: join(root, config.directory) });
}

try {
	assert.deepEqual(storage.diskNames(), fixture.names);
	assert.deepEqual(opened, []);
	assert.throws(() => storage.disk('missing'), /not configured/);
	assert.throws(() => storage.disk(), /not registered/);
	let attempts = 0;
	storage.registerDriver(fixture.driver, (name, config) => {
		if (++attempts === 1) throw new Error('temporary factory failure');
		return open(name, config);
	});
	assert.throws(() => storage.disk(), /temporary factory failure/);
	const original = storage.disk();
	assert.equal(storage.disk(fixture.default), original);
	assert.deepEqual(opened, [fixture.hostDirectory]);
	await original.put(fixture.key, fixture.payload);
	assert.equal(await readFile(join(root, fixture.hostDirectory, fixture.key), 'utf8'), fixture.payload);
	await assert.rejects(access(join(root, fixture.configured.archive.directory)), { code: 'ENOENT' });
	storage.registerDriver(fixture.driver, name => open(name, { driver: fixture.driver, directory: 'new-factory' }));
	assert.equal(storage.disk(), original);
	assert.equal(storage.disk(fixture.later), storage.disk(fixture.later));
	assert.deepEqual(opened, [fixture.hostDirectory, 'new-factory']);
	const replacement = new LocalStorageDisk(fixture.default, { driver: 'local', root: join(root, fixture.replacementDirectory) });
	storage.setDisk(fixture.default, replacement);
	storage.setDisk(fixture.extra, replacement);
	assert.deepEqual(storage.diskNames(), [...fixture.names, fixture.extra]);
	assert.equal(storage.disk(), replacement);
	assert.equal(storage.disk(fixture.extra), replacement);
	await storage.put(fixture.key, fixture.replacement);
	assert.equal(await original.readToString(fixture.key), fixture.payload);
	assert.equal(await storage.readToString(fixture.key), fixture.replacement);
} finally {
	await rm(root, { recursive: true, force: true });
}
console.log('TypeScript custom storage providers passed.');
