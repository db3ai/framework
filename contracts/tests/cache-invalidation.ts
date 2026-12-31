import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { Cache } from '@db3.ai/app/cache';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-invalidation-v1.json', import.meta.url), 'utf8')) as {
	key: string;
	value: null;
	acknowledged: boolean;
	timeoutMs: number;
	loads: { key: string; operation: 'forget' | 'clear' | 'set'; replacement?: string; published: string }[];
	refresh: { key: string; cached: string; replacement: string; published: string; ttlMs: number; thresholdMs: number };
};

/** Exercises acknowledged mutation and publication of already accepted cache work. */
export async function verifyCacheInvalidation(cache: Cache, peer = cache): Promise<void> {
	const { key, value, acknowledged, refresh } = fixture;
	assert.equal(await peer.forget(key), acknowledged);
	await cache.set(key, value);
	assert.equal(await peer.get(key), value);
	assert.equal(await peer.forget(key), acknowledged);
	assert.equal(await cache.get(key), undefined);
	assert.equal(await peer.forget(key), acknowledged);
	await assert.rejects(() => peer.forget(' '));
	for (const step of fixture.loads) {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const pending = cache.getOrSet(step.key, () => { started.resolve(); return release.promise; });
		try {
			await started.promise;
			if (step.operation === 'forget') assert.equal(await peer.forget(step.key), acknowledged);
			else if (step.operation === 'clear') await peer.clear();
			else await peer.set(step.key, step.replacement);
			assert.equal(await peer.get(step.key), step.replacement);
		} finally {
			release.resolve(step.published);
			assert.equal(await pending, step.published);
		}
		assert.equal(await peer.get(step.key), step.published);
	}

	await cache.set(refresh.key, refresh.cached, { ttl: refresh.ttlMs });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	try {
		const hit = await cache.getOrSet(refresh.key, () => { started.resolve(); return release.promise; },
			{ ttl: refresh.ttlMs, refreshThreshold: refresh.thresholdMs });
		assert.equal(hit, refresh.cached);
		await started.promise;
		assert.equal(await peer.forget(refresh.key), acknowledged);
		assert.equal(await peer.get(refresh.key), undefined);
		assert.equal(await cache.getOrSet(refresh.key, async () => refresh.replacement), refresh.replacement);
		assert.equal(await peer.get(refresh.key), refresh.replacement);
	} finally {
		release.resolve(refresh.published);
	}
	// The public cache API returns the old hit before its background write finishes.
	const deadline = performance.now() + fixture.timeoutMs;
	while (performance.now() < deadline) {
		if (await peer.get(refresh.key) === refresh.published) return;
		await delay(10);
	}
	assert.fail('the refresh accepted before invalidation never published');
}
