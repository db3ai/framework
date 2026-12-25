import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Cache } from '@db3.ai/app/cache';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-value-sizes-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	key: string;
	segment: string;
	repetitions: number;
	explicitLimitBytes: number;
};

/** Checks that an ordinary store retains larger direct writes and factory results. */
export async function verifyLargeCacheValue(store: Cache, peer = store): Promise<void> {
	assert.equal(fixture.version, 1);
	const value = { body: fixture.segment.repeat(fixture.repetitions) };
	assert.ok(Buffer.byteLength(JSON.stringify(value)) > fixture.explicitLimitBytes);
	await store.set(fixture.key, value);
	assert.deepEqual(await peer.get(fixture.key), value);
	assert.equal(await store.forget(fixture.key), true);
	assert.deepEqual(await store.getOrSet(fixture.key, () => value), value);
	assert.deepEqual(await peer.get(fixture.key), value);
	assert.equal(await store.forget(fixture.key), true);
}
