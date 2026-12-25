import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Cache } from '@db3.ai/app/cache';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-keys-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	space: string;
	preserved: string[];
	key: string;
	longKeys: { unit: string; count: number }[];
};
assert.equal(fixture.version, 1);

/** Checks the same key grammar through writes, cache-through reads and invalidation. */
async function verify(cache: Cache): Promise<void> {
	try {
		const { key, space, preserved, longKeys } = fixture;
		const wrapped = space + key + space;
		/** Rejects a cache miss where the equivalent spelling should already be present. */
		function unexpectedLoad(): never { throw new Error('a key alias caused another cache load'); }
		for (const blank of [...space, space, '']) {
			await assert.rejects(() => cache.get(blank));
			await assert.rejects(() => cache.set(blank, 'rejected'));
			await assert.rejects(() => cache.getOrSet(blank, async () => 'rejected'));
			await assert.rejects(() => cache.forget(blank));
		}
		await cache.set(wrapped, 'canonical');
		assert.equal(await cache.get(key), 'canonical');
		assert.equal(await cache.getOrSet(wrapped, unexpectedLoad), 'canonical');
		assert.equal(await cache.forget(wrapped), true);
		assert.equal(await cache.get(key), undefined);
		assert.equal(await cache.getOrSet(wrapped, async () => 'loaded'), 'loaded');
		for (const character of preserved) {
			const distinct = character + key + character;
			assert.equal(await cache.getOrSet(distinct, async () => 'separate'), 'separate');
			assert.equal(await cache.get(key), 'loaded');
			assert.equal(await cache.forget(distinct), true);
			assert.equal(await cache.get(distinct), undefined);
			assert.equal(await cache.get(key), 'loaded');
			await cache.set(character, 'significant character');
			assert.equal(await cache.get(character), 'significant character');
		}
		for (const { unit, count } of longKeys) {
			const logical = unit.repeat(count);
			await cache.set(logical, 'long');
			assert.equal(await cache.getOrSet(space + logical, unexpectedLoad), 'long');
			assert.equal(await cache.forget(logical + space), true);
			assert.equal(await cache.get(logical), undefined);
		}
	} finally {
		try { await cache.clear(); }
		finally { await cache.close(); }
	}
}

await verify(new Cache());
console.log('TypeScript portable memory cache keys passed.');
if (process.env.DB3_PORTABLE_CACHE_NAMESPACE) {
	const endpoint = new URL(process.env.DB3_TEST_REDIS_URL!);
	assert.ok(endpoint.protocol === 'redis:' && endpoint.hostname === '127.0.0.1');
	await verify(new Cache({ default: 'shared', stores: { shared: {
		driver: 'redis', url: endpoint.href, namespace: process.env.DB3_PORTABLE_CACHE_NAMESPACE,
		throwOnConnectError: true, throwOnErrors: true,
	} } }));
	console.log('TypeScript portable Redis cache keys passed.');
}
