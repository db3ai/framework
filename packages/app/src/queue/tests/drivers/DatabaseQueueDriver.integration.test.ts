import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ActiveRecord, Database } from '../../../db';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../../db/test/db';
import { DatabaseQueueDriver, FailedJob, type JobEnvelope, type QueueJob, QueuedJob } from '../../index';
import { Queue } from '@db3.ai/app/queue';
import { queueSelectionContract } from '../support/queueSelectionContract';

describe('DatabaseQueueDriver attempt fencing', () => {
	let generatedDatabase: GeneratedTestDatabase;
	let database: Database;
	let driver: DatabaseQueueDriver;
	queueSelectionContract(() => new Queue(database, { driver, queueMonitor: false }));

	beforeAll(async () => {
		generatedDatabase = await createGeneratedTestDatabase('database_queue_fencing');
		database = new Database(generatedDatabase.db, {
			reportSchemaDiff: false,
		});
		driver = new DatabaseQueueDriver(database);

		await database.install(
			QueuedJob,
			FailedJob,
		);
	});

	beforeEach(async () => {
		await ActiveRecord.withDb(generatedDatabase.db, async () => {
			await FailedJob.query().forceDelete();
			await QueuedJob.query().forceDelete();
		});
	});

	afterAll(async () => {
		await generatedDatabase?.destroy();
	});

	it('finds delayed, reserved and nested chained work without treating application data as job identities', async () => {
		const payload = testPayload();
		payload.job = 'host.prepare'; payload.data = { job: 'crm.private-data' };
		payload.chained = [{ job: 'host.step', data: {}, chained: [{ job: 'social.review', data: {} }] }];
		expect(await driver.hasPendingJobs('social.')).toBe(false);
		await driver.push({ queue: 'default', payload, delaySeconds: 60, createdAt: unixTimestamp() - 61 });
		expect(await driver.hasPendingJobs('social.')).toBe(true);
		expect(await driver.hasPendingJobs('crm.')).toBe(false);
		expect(await driver.hasPendingJobs('social.', ['social.review'])).toBe(false);
		const job = await driver.pop('default', { retryAfterSeconds: 90 });
		expect(await driver.hasPendingJobs('social.')).toBe(true);
		await driver.delete(job!);
		expect(await driver.hasPendingJobs('social.')).toBe(false);
	});

	it('cancels a delayed job that no worker has reserved, and never a reserved one', async () => {
		const waiting = await driver.push({ queue: 'default', payload: testPayload(), delaySeconds: 3600, createdAt: unixTimestamp() });
		const ready = await driver.push({ queue: 'default', payload: testPayload(), delaySeconds: 0, createdAt: unixTimestamp() });
		const job = await driver.pop('default', { retryAfterSeconds: 90 });
		expect(job!.id).toBe(ready);
		expect(await driver.cancel(job!.id)).toBe(false);
		expect(await driver.cancel(waiting)).toBe(true);
		expect(await driver.cancel(waiting)).toBe(false);
		expect(await ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.query().count())).toBe(1);
	});

	it('participates in a scoped transaction so rolled-back work is never visible to workers', async () => {
		await expect(database.transaction(async () => {
			await driver.push({ queue: 'default', payload: testPayload(), delaySeconds: 0, createdAt: unixTimestamp() });
			expect(await QueuedJob.query().count()).toBe(1);
			throw new Error('Rollback dispatch');
		})).rejects.toThrow('Rollback dispatch');
		await ActiveRecord.withDb(generatedDatabase.db, async () => {
			expect(await QueuedJob.query().count()).toBe(0);
		});
	});

	it('allows only the current attempt to change durable queue state', async () => {
		await driver.push({
			queue: 'default',
			payload: testPayload(),
			delaySeconds: 0,
			createdAt: unixTimestamp(),
		});

		const firstAttempt = await driver.pop('default', {
			retryAfterSeconds: 90,
		});

		expect(firstAttempt).toMatchObject({
			attempts: 1,
		});
		await expect(driver.release(firstAttempt as QueueJob, 0)).resolves.toBe(true);

		const secondAttempt = await driver.pop('default', {
			retryAfterSeconds: 90,
		});

		expect(secondAttempt).toMatchObject({
			attempts: 2,
		});
		await expect(driver.delete(firstAttempt as QueueJob)).resolves.toBe(false);
		await expect(driver.release(firstAttempt as QueueJob, 0)).resolves.toBe(false);
		await expect(driver.defer(firstAttempt as QueueJob, 0)).resolves.toBe(false);
		await expect(driver.fail(firstAttempt as QueueJob, new Error('Stale failure'))).resolves.toBe(false);
		await expect(driver.failedJobs()).resolves.toHaveLength(0);
		await expect(driver.touch(secondAttempt as QueueJob, 90)).resolves.toBe(true);
		await expect(driver.delete(secondAttempt as QueueJob)).resolves.toBe(true);
		await expect(driver.pop('default', {
			retryAfterSeconds: 90,
		})).resolves.toBeNull();
	});
});

/**
 * Creates a durable payload for database attempt-fencing tests.
 *
 * @returns Queue payload with a unique lifecycle identifier.
 */
function testPayload(): JobEnvelope {
	return {
		uuid: randomUUID(),
		displayName: 'FencedDatabaseJob',
		job: 'FencedDatabaseJob',
		maxTries: 3,
		data: {},
	};
}

/**
 * Returns the current whole-second Unix timestamp.
 *
 * @returns Current Unix timestamp.
 */
function unixTimestamp(): number {
	return Math.floor(Date.now() / 1000);
}
