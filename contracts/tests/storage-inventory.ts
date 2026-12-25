import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConsoleStorage } from '@db3.ai/app/console';
import { LocalStorageDisk, Storage, providedDisks, type StorageDiskConfig } from '@db3.ai/app/storage';

const fixture = JSON.parse(await readFile(new URL('../fixtures/storage-inventory-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	default: string;
	configured: Record<string, string>;
	provided: Record<string, StorageDiskConfig>;
	registered: string;
	expected: { name: string; driver: string | null; default: boolean }[];
	invalid: string[];
};
assert.equal(fixture.version, 1);
const sandbox = await mkdtemp(join(tmpdir(), 'db3-ts-disk-inventory-'));
let opened = 0;
/** Observes the exact declaration selected for a real local disk binding. */
function openLocal(name: string, config: StorageDiskConfig) {
	opened++;
	assert.ok('root' in config && typeof config.root === 'string');
	return new LocalStorageDisk(name, { driver: 'local', root: join(sandbox, config.root) });
}

try {
	const configured = Object.fromEntries(Object.entries(fixture.configured).map(
		([name, driver]) => [name, { driver, root: 'app-' + name }],
	));
	const environment = { DB3_STORAGE_DISKS: JSON.stringify(fixture.provided) };
	for (const invalid of fixture.invalid) assert.throws(() => providedDisks({ DB3_STORAGE_DISKS: invalid }));
	assert.deepEqual(providedDisks({}), {});
	assert.deepEqual(providedDisks(environment), fixture.provided);
	const storage = new Storage({ default: fixture.default, disks: configured, environment, drivers: { local: openLocal } });
	storage.setDisk(fixture.registered, new LocalStorageDisk(fixture.registered, { driver: 'local', root: join(sandbox, 'registered') }));
	const consoleStorage = new ConsoleStorage(storage, configured);
	assert.deepEqual(consoleStorage.disks(), fixture.expected);
	assert.deepEqual(storage.diskNames(), fixture.expected.map(item => item.name));
	assert.equal(storage.defaultDiskName, fixture.default);
	assert.equal(opened, 0);
	const shared = storage.disk('shared');
	await shared.put('owner.txt', 'host binding');
	assert.equal(await readFile(join(sandbox, 'host-shared', 'owner.txt'), 'utf8'), 'host binding');
	assert.equal(storage.disk('shared'), shared);
	assert.equal(opened, 1);
	assert.deepEqual(consoleStorage.disks(), fixture.expected);
	assert.deepEqual(new ConsoleStorage(new Storage({ environment: {} })).disks(),
		[{ name: 'local', driver: 'local', default: true }]);
} finally {
	await rm(sandbox, { recursive: true, force: true });
}
console.log('TypeScript storage discovery passed.');
