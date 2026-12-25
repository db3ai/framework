import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { Cache, CacheGetOrSetOptions } from '@db3.ai/app/cache';

type Count = { count: number } | null;
type Policy = { value: Count; ttlMs: number; thresholdMs: number };
type Entry = Policy & { key: string };

export const valuePolicy = JSON.parse(readFileSync(new URL('../fixtures/cache-value-policy-v1.json', import.meta.url), 'utf8')) as {
	defaultTtlMs: number;
	expirationCheckMs: number;
	retentionCheckMs: number;
	timeoutMs: number;
	expiring: Entry;
	steady: Entry;
	stale: Entry;
	replacement: Policy;
};

/** Exercises computed expiry and nonblocking refresh through the selected public cache. */
export async function verifyValuePolicy(store: Cache): Promise<void> {
	const { expiring, steady, stale, replacement } = valuePolicy;
	const policies = new Map([expiring, steady, stale, replacement].map(policy => [policy.value?.count, policy]));
	const options: CacheGetOrSetOptions<Count> = {
		ttl: value => policies.get(value?.count)!.ttlMs,
		refreshThreshold: value => policies.get(value?.count)!.thresholdMs,
	};
	await store.set('policy:default', true);
	for (const entry of [expiring, steady, stale]) {
		assert.deepEqual(await store.getOrSet(entry.key, () => entry.value, options), entry.value);
	}
	await delay(valuePolicy.expirationCheckMs);
	assert.equal(await store.get(expiring.key), undefined);
	let unexpectedLoads = 0;
	/** Records an unexpected load even if the adapter handles its error in the background. */
	function unexpectedLoad(): never {
		unexpectedLoads++;
		throw new Error('cache hit must not start this loader');
	}
	assert.deepEqual(await store.getOrSet(steady.key, unexpectedLoad, options), steady.value);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const deadline = new AbortController();
	try {
		const hit = store.getOrSet(stale.key, async () => {
			started.resolve();
			await release.promise;
			return replacement.value;
		}, options);
		await Promise.race([
			Promise.all([hit.then(value => assert.deepEqual(value, stale.value)), started.promise]),
			delay(valuePolicy.timeoutMs, undefined, { signal: deadline.signal }).then(() => assert.fail('stale hit must return while the refresh is blocked')),
		]);
		assert.deepEqual(await store.getOrSet(stale.key, unexpectedLoad, options), stale.value);
	} finally {
		deadline.abort();
		release.resolve();
	}
	await delay(valuePolicy.retentionCheckMs);
	assert.equal(await store.get('policy:default'), undefined);
	assert.deepEqual(await store.get(steady.key), steady.value);
	assert.equal(await store.get(stale.key), replacement.value);
	assert.equal(await store.getOrSet(stale.key, unexpectedLoad, options), replacement.value);
	assert.equal(unexpectedLoads, 0);
}
