import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Cache } from '@db3.ai/app/cache';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/cache-redis-failures-v1.json', import.meta.url), 'utf8'));

test('Redis connectivity and command failures follow the selected cache policy', async () => {
	for (const [setting, kind] of [
		['DB3_TEST_CACHE_DISCONNECTED_URL', 'connectionRejects'],
		['DB3_TEST_CACHE_FORBIDDEN_URL', 'commandRejects'],
	] as const) {
		const url = process.env[setting];
		assert.ok(url, 'Use the disposable failure-policy test runner.');
		assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url).hostname));
		for (const policy of fixture.policies) {
			const cache = new Cache({ default: 'shared', stores: { shared: { driver: 'redis', url, namespace: 'db3_policy',
				connectionTimeoutMs: fixture.connectionTimeoutMs, throwOnConnectError: policy.connect, throwOnErrors: policy.commands,
			} } });
			try {
				assert.equal(await cache.get(fixture.key), undefined);
				let loaded = 0;
				const operations = [
					() => cache.set(fixture.key, fixture.value),
					() => cache.getOrSet(fixture.key, () => { loaded++; return fixture.value; }),
					() => cache.forget(fixture.key),
				];
				for (const [index, operation] of operations.entries()) {
					if (policy[kind]) await assert.rejects(operation, policy.name);
					else assert.deepEqual(await operation(), index === 2 ? true : fixture.value, policy.name);
				}
				assert.equal(loaded, 1);
				await assert.rejects(cache.getOrSet(fixture.key, () => { throw new Error('fixture source error'); }), /fixture source error/);
				await cache.clear();
			} finally {
				await cache.close();
			}
		}
	}
});
