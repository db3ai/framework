import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ActiveRecord, Database } from '../../../db';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../../db/test/db';
import { DatabaseQueueDriver, FailedJob, type JobEnvelope, type QueueJob, QueuedJob } from '../../index';
import { Queue, QueueRetryLaterError, QueueTerminalError, type QueueRetryBackoff } from '@db3.ai/app/queue';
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

	it('follows the shared expired final reservation cases', async () => {
		const root = process.env.DB3_CONTRACTS_DIR;
		const fixture = root ? join(root, 'fixtures/queue-expiry.json')
			: new URL('../../../../../../contracts/fixtures/queue-expiry.json', import.meta.url);
		const contract = JSON.parse(await readFile(fixture, 'utf8')) as {
			maxAttempts: number;
			attemptsBeforeExpiry: number;
			cases: { handler: string; replacementAttempts: number[]; finalStatus: string }[];
		};
		const queue = new Queue(database, { driver, queueMonitor: false, retryAfterSeconds: 90 });
		for (const example of contract.cases) {
			const name = `expiry-${example.handler}`;
			const id = await queue.dispatch(name, {}, { queue: name, maxTries: contract.maxAttempts });
			const abandoned = await driver.pop(name, { retryAfterSeconds: 90 });
			expect(abandoned).toMatchObject({ id, attempts: contract.attemptsBeforeExpiry });
			await ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.where('id', id).patch({ reservedAt: 0 }));

			const attempts: number[] = [];
			/** Records the replacement's attempt and exercises the application's selected outcome. */
			queue.registerHandler(name, async job => {
				expect(await driver.delete(abandoned!)).toBe(false);
				attempts.push(job.attempts);
				if (example.handler === 'failure') throw new Error('The replacement handler failed.');
				if (example.handler === 'defer' && attempts.length === 1) throw new QueueRetryLaterError(0);
			});
			if (example.handler === 'defer') {
				await expect(queue.workNextJob(name)).resolves.toMatchObject({
					status: 'deferred', job: { id, attempts: contract.attemptsBeforeExpiry },
				});
			}
			await expect(queue.workNextJob(name)).resolves.toMatchObject({ status: example.finalStatus, job: { id } });
			expect(attempts).toEqual(example.replacementAttempts);
			await expect(queue.workNextJob(name)).resolves.toBeNull();
		}
	});

	it('replays the shared terminal failure with a fresh delivery, policy overrides and audit lineage', async () => {
		const root = process.env.DB3_CONTRACTS_DIR;
		const file = root ? join(root, 'fixtures/queue-replay.json')
			: new URL('../../../../../../contracts/fixtures/queue-replay.json', import.meta.url);
		const fixture = JSON.parse(await readFile(file, 'utf8')) as {
			sourceQueue: string; retryQueue: string; job: string; data: Record<string, unknown>;
			sourceAttempts: number; retryAttempts: number; firstAttempt: number; delaySeconds: number; failure: string;
		};
		const queue = new Queue(database, { driver, queueMonitor: false });
		const source = await queue.dispatch(fixture.job, fixture.data, {
			queue: fixture.sourceQueue, maxTries: fixture.sourceAttempts,
		});
		await expect(queue.retryFailed(source)).rejects.toThrow('was not found');
		/** Makes the original delivery fail after its configured try budget. */
		queue.registerHandler(fixture.job, async () => { throw new Error(fixture.failure); });
		await expect(queue.workNextJob(fixture.sourceQueue)).resolves.toMatchObject({ status: 'failed', job: { id: source } });
		const [original] = await queue.failedJobs(1);
		expect(original).toMatchObject({ queue: fixture.sourceQueue, exception: expect.stringContaining(fixture.failure) });
		const delayed = await queue.retryFailed(original.id, {
			queue: fixture.retryQueue, maxTries: fixture.retryAttempts, delaySeconds: fixture.delaySeconds,
		});
		const immediate = await queue.retryFailed(original.id);
		expect(new Set([source, delayed, immediate]).size).toBe(3);
		const queued = await ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.where('id', delayed).first());
		expect(queued).toMatchObject({
			queue: fixture.retryQueue,
			payload: {
				job: fixture.job, data: fixture.data, maxTries: fixture.retryAttempts,
				retryOf: { failedJobId: original.id, jobUuid: original.payload.uuid },
			},
		});
		expect(queued?.payload?.uuid).not.toBe(original.payload.uuid);
		await expect(queue.workNextJob(fixture.retryQueue)).resolves.toBeNull();
		/** Verifies the default replay begins at its first attempt with the original data. */
		queue.registerHandler(fixture.job, async job => {
			expect(job).toMatchObject({
				id: immediate, attempts: fixture.firstAttempt,
				payload: {
					data: fixture.data, maxTries: fixture.sourceAttempts,
					retryOf: { failedJobId: original.id, jobUuid: original.payload.uuid },
				},
			});
		});
		await expect(queue.workNextJob(fixture.sourceQueue)).resolves.toMatchObject({ status: 'succeeded', job: { id: immediate } });
		await expect(driver.failedJob(original.id)).resolves.toEqual(original);
	});

	it('persists the shared retry backoff, deadlines, deferrals and replay policy in MariaDB', async () => {
		const root = process.env.DB3_CONTRACTS_DIR;
		const name = 'fixtures/queue-retry-policy-v1.json';
		const file = root ? join(root, name) : new URL(`../../../../../../contracts/${name}`, import.meta.url);
		const fixture = JSON.parse(await readFile(file, 'utf8')) as {
			version: number;
			cases: { name: string; policy: QueueRetryBackoff; delays: [number, number][] }[];
			deadline: {
				policy: QueueRetryBackoff; sourceWindowSeconds: number; replacementWindowSeconds: number;
				firstDelaySeconds: number; maxAttempts: number;
			};
		};
		expect(fixture.version).toBe(1);
		const producer = new Queue(database, { driver, queueMonitor: false });
		const worker = new Queue(database, { driver, queueMonitor: false, retryDelaySeconds: 97 });
		for (const example of fixture.cases) {
			const id = await producer.dispatch(example.name, {}, {
				queue: example.name, backoff: example.policy, maxTries: example.delays.length + 1,
			});
			worker.registerHandler(example.name, async () => { throw new Error('Retry policy fixture failed.'); });
			for (const [index, [minimum, maximum]] of example.delays.entries()) {
				const now = unixTimestamp();
				const result = await worker.workNextJob(example.name);
				expect(result).toMatchObject({ status: 'released', job: { id, attempts: index + 1 } });
				const delay = result?.delaySeconds ?? -1;
				expect(delay).toBeGreaterThanOrEqual(minimum);
				expect(delay).toBeLessThanOrEqual(maximum);
				await ActiveRecord.withDb(generatedDatabase.db, async () => {
					const row = await QueuedJob.where('id', id).first();
					expect(row?.payload?.backoff).toEqual(example.policy);
					expect(row?.availableAt).toBeGreaterThanOrEqual(now + delay);
					expect(row?.availableAt).toBeLessThanOrEqual(unixTimestamp() + delay);
					await QueuedJob.where('id', id).patch({ availableAt: 0 });
				});
			}
			await expect(worker.workNextJob(example.name)).resolves.toMatchObject({ status: 'failed', job: { id } });
		}

		const { policy, sourceWindowSeconds, replacementWindowSeconds, firstDelaySeconds, maxAttempts } = fixture.deadline;
		const source = await producer.dispatch('deadline', {}, { queue: 'deadline', backoff: policy, retryUntilSeconds: sourceWindowSeconds, maxTries: maxAttempts });
		worker.registerHandler('deadline', async () => { throw new QueueRetryLaterError(0); });
		await expect(worker.workNextJob('deadline')).resolves.toMatchObject({ status: 'deferred', job: { id: source, attempts: 0 } });
		worker.registerHandler('deadline', async () => { throw new Error('A retry would miss the deadline.'); });
		await expect(worker.workNextJob('deadline')).resolves.toMatchObject({ status: 'failed', job: { id: source, attempts: 1 } });
		const original = (await worker.failedJobs()).find(row => row.queue === 'deadline');
		expect(original?.payload).toMatchObject({ backoff: policy, retryUntil: expect.any(Number) });
		const replay = await worker.retryFailed(original!.id, { queue: 'replacement', retryUntilSeconds: replacementWindowSeconds });
		const noWindow = await worker.retryFailed(original!.id, { queue: 'permanent' });
		const rows = await ActiveRecord.withDb(generatedDatabase.db, async () => ({
			replay: await QueuedJob.where('id', replay).first(),
			noWindow: await QueuedJob.where('id', noWindow).first(),
		}));
		expect(rows.replay?.payload?.retryUntil).toBeGreaterThan(original!.payload.retryUntil!);
		expect(rows.noWindow?.payload?.retryUntil).toBeUndefined();
		await expect(worker.workNextJob('replacement')).resolves.toMatchObject({ status: 'released', delaySeconds: firstDelaySeconds });
		worker.registerHandler('deadline', async () => { throw new QueueTerminalError('The request is permanently invalid.'); });
		await expect(worker.workNextJob('permanent')).resolves.toMatchObject({ status: 'failed', job: { id: noWindow, attempts: 1 } });
		await expect(driver.failedJob(original!.id)).resolves.toEqual(original);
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
