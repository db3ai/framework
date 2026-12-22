import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { createClient } from '@redis/client';
import { App } from '@db3.ai/app/server';
import { QueueWorker, RedisQueueDriver } from '@db3.ai/app/queue';
import knex from 'knex';

const url = process.env.DB3_TEST_REDIS_URL;
assert.ok(url && /^redis:\/\/127\.0\.0\.1:\d+\/\d+$/.test(url), 'Use a disposable loopback test Redis');
const prefix = 'db3_queue_test_' + randomUUID();
const editions = ['typescript', 'go', 'rust'] as const;
type Edition = typeof editions[number];
const execute = promisify(execFile);
const binaries = { go: process.argv[2], rust: process.argv[3] };
const driver = new RedisQueueDriver({ url, keyPrefix: prefix });
const app = new App({
	db: knex({ client: 'mysql2', pool: { min: 0, max: 1 } }),
	dbOptions: { queryMonitor: false },
	queue: { driver, queueMonitor: false },
});
const worker = new QueueWorker(app.queue, 'notes');
app.queue.registerHandler('notes.preview', async job => {
	driver.retainResult(job, { worker: 'typescript', input: job.payload.data }, 60_000);
});

/** Dispatches through a native driver or runs exactly one registered handler in its own process. */
async function native(edition: Exclude<Edition, 'typescript'>, data?: object): Promise<string> {
	const args = data ? [prefix, JSON.stringify(data)] : [prefix];
	const { stdout } = await execute(binaries[edition], args, { timeout: 15_000 });
	return stdout.trim();
}

/** Submits portable JSON with values that previously changed during Lua re-encoding. */
async function push(producer: Edition, sequence: number) {
	const input = { producer, sequence, tags: [], note: 'Résumé 🧪', optional: null, revision: Number.MAX_SAFE_INTEGER };
	const id = producer === 'typescript'
		? String(await app.queue.dispatch('notes.preview', input, { queue: 'notes', maxTries: 2 }))
		: await native(producer, input);
	assert.match(id, /^\d+$/);
	return { id, input };
}

/** Returns the ID actually claimed by the selected worker, independent of dispatch order. */
async function consume(edition: Edition): Promise<string> {
	if (edition !== 'typescript') return native(edition);
	const result = await worker.workOnce();
	assert.equal(result?.status, 'succeeded');
	return String(result.job.id);
}

/** Checks the retained result and original payload using the public inspection API. */
async function verify(job: Awaited<ReturnType<typeof push>>, edition: Edition) {
	const snapshot = await driver.inspect(job.id);
	assert.equal(snapshot?.status, 'succeeded');
	assert.deepEqual(snapshot.payload.data, job.input);
	assert.deepEqual(snapshot.result, { worker: edition, input: job.input });
}

/** Deletes only this run's random namespace, including short-lived result keys. */
async function cleanup() {
	const client = createClient({ url, socket: { reconnectStrategy: false } });
	await client.connect();
	try {
		for await (const keys of client.scanIterator({ MATCH: prefix + ':*' })) {
			if (keys.length) await client.unlink(keys);
		}
	} finally {
		await client.close();
	}
}

try {
	const seen = new Set<string>();
	for (const producer of editions) {
		for (const consumer of editions) {
			const job = await push(producer, seen.size);
			assert.ok(!seen.has(job.id));
			seen.add(job.id);
			assert.equal(await consume(consumer), job.id);
			await verify(job, consumer);
			console.log(producer, '->', consumer, 'passed');
		}
	}
	const jobs = await Promise.all(editions.map((edition, index) => push(edition, index + seen.size)));
	const claimed = await Promise.all(editions.map(consume));
	assert.equal(new Set(claimed).size, editions.length);
	for (const job of jobs) {
		assert.ok(claimed.includes(job.id) && !seen.has(job.id));
		await verify(job, editions[claimed.indexOf(job.id)]);
	}
	assert.equal(await worker.workOnce(), null);
	assert.deepEqual(await driver.failedJobs(), []);
	console.log('Concurrent claims returned distinct IDs, all results matched and the queue drained.');
} finally {
	await worker.stopAndDrain();
	await app.close();
	await driver.close();
	await cleanup();
}
