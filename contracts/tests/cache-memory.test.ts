import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Cache, type CacheStoreOptions } from '@db3.ai/app/cache';
import { valuePolicy, verifyValuePolicy } from './cache-value-policy.js';
import { verifyCacheInvalidation } from './cache-invalidation.js';
import { verifyLargeCacheValue } from './cache-value-sizes.js';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-memory-v1.json', import.meta.url), 'utf8')) as {
	maxEntries: number;
	selectedStore: string;
	requestedStore: string;
	rejectedStore: string;
	inactiveStore: string;
	missingStore: string;
	operations: (
		| { op: 'set'; key: string; value: unknown }
		| { op: 'get'; key: string; hit: boolean; value?: unknown }
		| { op: 'forget'; key: string }
		| { op: 'clear' }
	)[];
};

test('memory cache acknowledges invalidation and permits earlier work to refill the key', { timeout: 8_000 }, async () => {
	const cache = new Cache();
	try { await verifyCacheInvalidation(cache); }
	finally { await cache.close(); }
});

test('the selected memory store distinguishes empty values, scopes keys and evicts least recently used entries', async () => {
	const stores: Record<string, CacheStoreOptions> = {
		[fixture.selectedStore]: { driver: 'memory', maxEntries: fixture.maxEntries },
		[fixture.inactiveStore]: { driver: 'redis', url: '', namespace: '' },
	};
	assert.throws(() => new Cache({ default: fixture.missingStore, stores }), /is not configured/);
	assert.throws(() => new Cache({ default: fixture.rejectedStore, stores }), /is not configured/);
	const cache = new Cache({ default: fixture.requestedStore, stores });
	try {
		for (const operation of fixture.operations) {
			switch (operation.op) {
				case 'set':
					await cache.set(operation.key, operation.value);
					break;
				case 'get':
					assert.deepEqual(await cache.get(operation.key), operation.hit ? operation.value : undefined, operation.key);
					break;
				case 'forget':
					await cache.forget(operation.key);
					break;
				case 'clear':
					await cache.clear();
					break;
			}
		}
	} finally {
		await cache.close();
	}
});

test('the application memory cache accepts larger direct writes and factory results', async () => {
	const cache = new Cache();
	try { await verifyLargeCacheValue(cache); }
	finally { await cache.close(); }
});

test('memory cache derives expiry and refresh from values', async () => {
	const cache = new Cache({ stores: { memory: { driver: 'memory', ttl: valuePolicy.defaultTtlMs } } });
	try {
		await verifyValuePolicy(cache);
	} finally {
		await cache.close();
	}
});
