import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Cache } from '@db3.ai/app/cache';

type Projection = { statistics: { count: number } };
const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-value-ownership-v1.json', import.meta.url), 'utf8')) as {
	maxEntries: number;
	key: string;
	factoryKey: string;
	thirdKey: string;
	initial: Projection;
	writerEdit: number;
	readerEdit: number;
	loaded: Projection;
	loaderEdit: number;
	replacement: Projection;
	third: Projection;
	modes: { shared: boolean; afterWrite: number; afterRead: number; afterLoad: number }[];
};

for (const mode of fixture.modes) {
	test(mode.shared ? 'memory can share mutable values' : 'memory copies values by default', async () => {
		const { key, factoryKey, thirdKey, maxEntries, replacement, third } = fixture;
		const cache = new Cache({ default: 'notes', stores: {
			notes: { driver: 'memory', maxEntries, clone: mode.shared ? false : undefined },
			unused: { driver: 'redis', url: '', namespace: '' },
		} });
		try {
			const input = structuredClone(fixture.initial);
			await cache.set(key, input);
			input.statistics.count = fixture.writerEdit;
			const read = await cache.get<Projection>(key);
			assert.equal(read?.statistics.count, mode.afterWrite);
			assert.ok(read);
			read.statistics.count = fixture.readerEdit;
			assert.equal((await cache.get<Projection>(key))?.statistics.count, mode.afterRead);
			if (!mode.shared) {
				await assert.rejects(cache.set(key, { render() { return 0; } }), /must be cloneable/);
				assert.deepEqual(await cache.get(key), fixture.initial);
			}

			let loads = 0;
			/** Supplies one projection for concurrent cache-through readers. */
			async function load(): Promise<Projection> {
				loads++;
				return structuredClone(fixture.loaded);
			}
			const [first, second] = await Promise.all([cache.getOrSet(factoryKey, load), cache.getOrSet(factoryKey, load)]);
			assert.equal(loads, 1);
			first.statistics.count = fixture.loaderEdit;
			assert.equal(second.statistics.count, mode.afterLoad);
			assert.equal((await cache.get<Projection>(factoryKey))?.statistics.count, mode.afterLoad);

			await cache.set(key, structuredClone(replacement));
			read.statistics.count = fixture.readerEdit;
			assert.deepEqual(await cache.get(key), replacement);
			await cache.set(thirdKey, structuredClone(third));
			assert.equal(await cache.get(factoryKey), undefined);
			assert.deepEqual(await cache.get(thirdKey), third);
			await cache.forget(key);
			assert.equal(await cache.get(key), undefined);
			await cache.set(key, null);
			assert.equal(await cache.get(key), null);
		} finally {
			await cache.close();
		}
	});
}
