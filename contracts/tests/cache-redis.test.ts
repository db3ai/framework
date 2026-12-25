import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Cache } from '@db3.ai/app/cache';
import { valuePolicy, verifyValuePolicy } from './cache-value-policy.js';
import { verifyCacheInvalidation } from './cache-invalidation.js';
import { verifyLargeCacheValue } from './cache-value-sizes.js';

type Store = 'primary' | 'peer' | 'other';
type Operation =
	| { op: 'set'; store: Store; key: string; value: unknown; ttlMs?: number }
	| { op: 'get'; store: Store; key: string; hit: boolean; value?: unknown }
	| { op: 'forget'; store: Store; key: string }
	| { op: 'clear'; store: Store }
	| { op: 'wait'; durationMs: number };

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-redis-v1.json', import.meta.url), 'utf8')) as {
	operations: Operation[];
};

/** Opens a Redis-backed framework cache with disposable ownership. */
function cache(url: string, namespace: string, ttl?: number): Cache {
	return new Cache({ default: 'shared', stores: { shared: {
		driver: 'redis', url, namespace, ttl, connectionTimeoutMs: 2_000, clearBatchSize: 1,
		throwOnConnectError: true, throwOnErrors: true,
	} } });
}

test('Redis cache acknowledges peer invalidation and permits earlier work to refill the key', { timeout: 8_000 }, async () => {
	const url = process.env.DB3_TEST_REDIS_URL;
	assert.ok(url);
	const endpoint = new URL(url);
	assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname));
	const namespace = 'db3_invalidation_' + randomUUID();
	const primary = cache(url, namespace);
	const peer = cache(url, namespace);
	try { await verifyCacheInvalidation(primary, peer); }
	finally {
		try { await primary.clear(); }
		finally { await Promise.all([primary.close(), peer.close()]); }
	}
});

test('shared Redis cache preserves JSON, expiry and independent namespaces', async () => {
	const url = process.env.DB3_TEST_REDIS_URL;
	assert.ok(url, 'Set DB3_TEST_REDIS_URL to a disposable Redis/Valkey server.');
	const endpoint = new URL(url);
	assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname));
	const namespace = 'db3_test_' + randomUUID();
	const stores = {
		primary: cache('\ufeff' + url + '\u2029', '\ufeff' + namespace + '\u2029'),
		peer: cache(url, namespace),
		other: cache(url, namespace + '_other'),
	};
	try {
		for (const operation of fixture.operations) {
			if (operation.op === 'wait') {
				await delay(operation.durationMs);
				continue;
			}
			const store = stores[operation.store];
			switch (operation.op) {
				case 'set':
					await store.set(operation.key, operation.value, { ttl: operation.ttlMs });
					break;
				case 'get':
					assert.deepEqual(await store.get(operation.key), operation.hit ? operation.value : undefined, operation.key);
					break;
				case 'forget': await store.forget(operation.key); break;
				case 'clear': await store.clear(); break;
			}
		}
		await verifyLargeCacheValue(stores.primary, stores.peer);
	} finally {
		try {
			await Promise.all([stores.primary.clear(), stores.other.clear()]);
		} finally {
			await Promise.all(Object.values(stores).map(store => store.close()));
		}
	}
});

test('shared Redis cache derives expiry and refresh from values', async () => {
	const url = process.env.DB3_TEST_REDIS_URL;
	assert.ok(url, 'Set DB3_TEST_REDIS_URL to a disposable Redis/Valkey server.');
	const endpoint = new URL(url);
	assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname));
	const store = cache(url, 'db3_policy_' + randomUUID(), valuePolicy.defaultTtlMs);
	try {
		await verifyValuePolicy(store);
	} finally {
		try { await store.clear(); } finally { await store.close(); }
	}
});
