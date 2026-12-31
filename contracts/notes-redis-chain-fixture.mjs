import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@redis/client';
import { tsImport } from 'tsx/esm/api';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const summaryQueue = 'notes-summary-chain';
const recordedQueue = 'notes-scheduled';
const summaryKind = 'demo.refresh-workspace-summary';

/** Rotates every Notes edition through submission, parent recovery and successor execution. */
export async function exerciseMixedRedisChain(roles, broker, operations) {
	const controller = roles.find(role => role.edition.name === 'TypeScript');
	const importer = pathToFileURL(join(controller.edition.cwd, 'package.json')).href;
	const { RedisQueueDriver } = await tsImport('@db3.ai/app/queue', importer);
	for (const [index, producer] of roles.entries()) {
		const parent = roles[(index + 1) % roles.length];
		const child = roles[(index + 2) % roles.length];
		await verifyCompatibilityCase('workflows.redis-chain-handoff.v1', producer.edition.name, () =>
			exerciseChainHandoff(producer, parent, child, broker, RedisQueueDriver, operations));
	}
}

/** Recovers an expired parent and an interrupted SQL acknowledgement with exactly one successor each. */
async function exerciseChainHandoff(producer, parent, child, broker, RedisQueueDriver, { invoke, clear, assertRecorded }) {
	const prefix = 'db3:notes-mixed-chain:' + randomBytes(8).toString('hex');
	const client = createClient({ url: broker, socket: { reconnectStrategy: false } });
	client.on('error', () => {});
	const driver = new RedisQueueDriver({ url: broker, keyPrefix: prefix });
	/** Selects the disposable lane while retaining each worker's application database. */
	const settings = role => ({ ...role.env, QUEUE_DRIVER: 'redis', QUEUE_REDIS_URL: broker, QUEUE_REDIS_PREFIX: prefix });
	/** Executes a command from the selected Notes installation. */
	const run = (role, ...args) => invoke(role.edition, role.edition.command, [...role.edition.console, ...args], settings(role));
	/** Admits exactly one delivery through the production worker entry point. */
	const once = (role, lane) => run(role, 'queue:work', '--once', '--queue', lane);
	const jobs = prefix + ':jobs';
	try {
		await client.connect();
		const { deliveryId } = JSON.parse(run(producer, 'queue:chain-summary', '2').split('\n').at(-1));
		const abandoned = await driver.pop(summaryQueue, { retryAfterSeconds: 0.1 });
		assert.equal(abandoned?.id, deliveryId);
		assert.equal(abandoned.attempts, 1);
		assert.deepEqual(abandoned.payload.data, { expectedCount: 2 });
		assert.deepEqual(await client.hKeys(jobs), [deliveryId]);
		await driver.waitForWork({ queues: [summaryQueue] }, { timeoutMs: 3_000 });
		const successor = { job: summaryKind, data: {}, maxTries: 1, displayName: summaryKind, uuid: randomUUID() };
		assert.equal(await driver.completeWithSuccessor(abandoned, {
			queue: summaryQueue, payload: successor, delaySeconds: 0, createdAt: Math.floor(Date.now() / 1000),
		}), null, 'An expired parent attempt cannot release a successor.');
		assert.deepEqual(await client.hKeys(jobs), [deliveryId]);
		assert.match(once(parent, summaryQueue), /Notes workspace summary: 2 saved notes/);
		assert.equal(await driver.inspect(deliveryId), null);
		const [next, ...extra] = await client.hKeys(jobs);
		assert.ok(next && next !== deliveryId);
		assert.deepEqual(extra, []);
		const { payload, status } = await driver.inspect(next);
		assert.equal(status, 'queued');
		assert.equal(payload.job, summaryKind);
		assert.notEqual(payload.uuid, abandoned.payload.uuid);
		assert.deepEqual(payload.data, {});
		assert.equal(payload.maxTries, abandoned.payload.maxTries);
		assert.deepEqual(payload.backoff, abandoned.payload.backoff);
		assert.match(once(child, summaryQueue), /Notes workspace summary: 2 saved notes/);
		assert.deepEqual(await client.hKeys(jobs), []);
		console.log(`${producer.edition.name} submitted the Redis chain, ${parent.edition.name} recovered its parent, and ${child.edition.name} ran its sole successor`);

		const receipt = JSON.parse(run(producer, 'queue:record-summary').split('\n').at(-1));
		const saved = JSON.parse(await client.hGet(jobs, receipt.deliveryId));
		await assertRecorded(producer.edition, producer.schema, settings(producer), receipt);
		saved.payload.chained = [{ job: summaryKind, data: {} }];
		const duplicate = await driver.push({ queue: recordedQueue, payload: saved.payload, delaySeconds: 0, createdAt: saved.createdAt });
		once(producer, recordedQueue);
		assert.equal(await driver.inspect(duplicate), null);
		assert.deepEqual(await client.hKeys(jobs), [], 'A duplicate broker delivery cannot publish a recorded run’s successor.');

		// Restore the original Redis delivery after the verified SQL completion to model an interrupted acknowledgement.
		saved.attempts = 1;
		await client.multi().hSet(jobs, receipt.deliveryId, JSON.stringify(saved))
			.rPush(prefix + ':queues:' + recordedQueue + ':ready', receipt.deliveryId).exec();
		once(producer, recordedQueue);
		assert.equal(await driver.inspect(receipt.deliveryId), null);
		const [recordedChild, ...other] = await client.hKeys(jobs);
		assert.ok(recordedChild && recordedChild !== receipt.deliveryId && recordedChild !== duplicate);
		assert.deepEqual(other, []);
		assert.match(once(child, recordedQueue), /Notes workspace summary: 2 saved notes/);
		assert.deepEqual(await client.hKeys(jobs), []);
		const [attempts] = await producer.admin.query(
			'SELECT status,delivery_id FROM ??.job_run_attempts WHERE run_id=?', [producer.schema, receipt.runId],
		);
		assert.deepEqual(attempts, [{ status: 'completed', delivery_id: receipt.deliveryId }]);
		console.log(`${producer.edition.name} Redis redelivery finished a recorded chain after SQL completion, preserving one attempt and releasing one successor`);
	} finally {
		try { await driver.close(); }
		finally {
			try { if (client.isOpen) await client.close(); }
			finally { await clear(broker, prefix); }
		}
	}
}
