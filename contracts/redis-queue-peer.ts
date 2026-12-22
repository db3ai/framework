import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createClient } from '@redis/client';
import { App } from '@db3.ai/app/server';
import { RedisQueueDriver, type JobEnvelope } from '@db3.ai/app/queue';
import knex from 'knex';

const [mode, prefix, id, nativeFailureID] = process.argv.slice(2);
assert.ok(['seed', 'consume', 'relay', 'inspect', 'inspect-result', 'replay', 'consume-replay'].includes(mode) && prefix?.startsWith('db3_queue_test_'));
const url = process.env.DB3_TEST_REDIS_URL;
assert.ok(url);
const endpoint = new URL(url);
assert.ok(endpoint.protocol === 'redis:' && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
const fixture = JSON.parse(await readFile(new URL('fixtures/redis-queue-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	queue: string;
	legacyAttempts: number;
	payload: JobEnvelope;
	result: unknown;
	nativeFailure: string;
	typescriptFailure: string;
	replay: { queue: string; maxTries: number; delaySeconds: number; firstAttempt: number };
};
assert.equal(fixture.version, 1);
const driver = new RedisQueueDriver({ url, keyPrefix: prefix });

try {
	if (mode === 'seed') {
		const createdAt = Math.floor(Date.now() / 1000);
		const seeded = await driver.push({ queue: fixture.queue, payload: fixture.payload, createdAt, delaySeconds: 0 });
		const legacy = await seedLegacyReservation(url, prefix, createdAt);
		process.stdout.write(JSON.stringify({ seeded, legacy }));
	} else if (mode === 'relay') {
		assert.ok(id);
		const delivery = await driver.pop(fixture.queue, { retryAfterSeconds: 10 });
		assert.equal(delivery?.id, id);
		assert.equal(delivery.attempts, 1);
		assert.deepEqual(delivery.payload, fixture.payload);
		assert.equal(await driver.release(delivery, 0), true);
	} else if (mode === 'inspect') {
		assert.ok(id);
		const failure = await driver.failedJob(id);
		assert.equal(failure?.exception, fixture.nativeFailure);
		assert.deepEqual(failure?.payload, fixture.payload);
	} else if (mode === 'inspect-result') {
		assert.ok(id);
		assert.deepEqual(await driver.inspect(id), { status: 'succeeded', payload: fixture.payload, result: fixture.result });
	} else if (mode === 'replay') {
		assert.ok(id);
		const app = new App({ db: knex({ client: 'mysql2', pool: { min: 0, max: 1 } }), queue: { driver, queueMonitor: false }, dbOptions: { queryMonitor: false } });
		try {
			const failure = await driver.failedJob(id);
			assert.ok(failure);
			const replacement = await app.queue.retryFailed(id, { queue: fixture.replay.queue, maxTries: fixture.replay.maxTries });
			assert.notEqual(replacement, id);
			assert.deepEqual(await driver.failedJob(id), failure);
			process.stdout.write(String(replacement));
		} finally {
			await app.close();
		}
	} else if (mode === 'consume-replay') {
		assert.ok(id && nativeFailureID);
		const failure = await driver.failedJob(nativeFailureID);
		assert.ok(failure);
		const delivery = await driver.pop(fixture.replay.queue, { retryAfterSeconds: 10 });
		assert.equal(delivery?.id, id);
		assert.equal(delivery.attempts, fixture.replay.firstAttempt);
		const { retryUntil: _expired, ...source } = failure.payload;
		assert.notEqual(delivery.payload.uuid, source.uuid);
		assert.deepEqual(delivery.payload, {
			...source, uuid: delivery.payload.uuid, maxTries: fixture.replay.maxTries,
			retryOf: { failedJobId: nativeFailureID, jobUuid: source.uuid },
		});
		driver.retainResult(delivery, fixture.result, 60_000);
		assert.equal(await driver.delete(delivery), true);
		assert.deepEqual(await driver.failedJob(nativeFailureID), failure);
	} else {
		assert.ok(id && nativeFailureID);
		const failure = await driver.failedJob(nativeFailureID);
		assert.equal(failure?.exception, fixture.nativeFailure);
		assert.deepEqual(failure?.payload, fixture.payload);
		const first = await driver.pop(fixture.queue, { retryAfterSeconds: 10 });
		assert.equal(first?.id, id);
		assert.equal(first.attempts, 1);
		assert.deepEqual(first.payload, fixture.payload);
		assert.equal(await driver.release(first, 0), true);
		const retry = await driver.pop(fixture.queue, { retryAfterSeconds: 10 });
		assert.equal(retry?.id, id);
		assert.equal(retry.attempts, 2);
		assert.deepEqual(retry.payload, fixture.payload);
		assert.equal(await driver.fail(retry, new Error(fixture.typescriptFailure)), true);
	}
} finally {
	await driver.close();
}

/** Inserts an older, expired reservation whose attempt count follows its application payload. */
async function seedLegacyReservation(url: string, prefix: string, now: number): Promise<string> {
	const client = createClient({ url, socket: { connectTimeout: 2_000, reconnectStrategy: false } });
	client.on('error', () => {});
	await client.connect();
	try {
		const id = String(await client.incr(`${prefix}:ids`));
		const header = JSON.stringify({ id, queue: fixture.queue, createdAt: now - 120,
			availableAt: now - 120, reservedAt: now - 90 });
		const record = header.slice(0, -1) + String.raw`,"\u0070ayload":`
			+ JSON.stringify(fixture.payload) + ',"attempts":' + fixture.legacyAttempts + '}';
		await client.multi()
			.hSet(`${prefix}:jobs`, id, record)
			.zAdd(`${prefix}:queues:${fixture.queue}:reserved`, { score: now - 30, value: id })
			.exec();
		return id;
	} finally {
		await client.close();
	}
}
