import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActiveRecord, Database } from '../../db';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../db/test/db';
import { FailedJob, Queue, QueueableJob, type QueueableJobContext, QueuedJob } from '../../queue';
import { App } from '../../server';
import { ScheduledOccurrence, Scheduler } from '..';

/**
 * Serializable job used to verify scheduled queue execution.
 */
class ScheduledRecordingJob extends QueueableJob {
	static handled = 0;

	/**
	 * Creates a recording job with an empty persisted payload.
	 */
	constructor() {
		super({});
	}

	/**
	 * Records one queue execution.
	 *
	 * @param _context - Queue runtime context.
	 */
	async handle(_context: QueueableJobContext): Promise<void> {
		ScheduledRecordingJob.handled += 1;
	}
}

/**
 * Serializable job that always fails for retry lifecycle assertions.
 */
class ScheduledFailingJob extends QueueableJob {
	/**
	 * Creates a failing job with an empty persisted payload.
	 */
	constructor() {
		super({});
	}

	/**
	 * Raises the deterministic test failure.
	 */
	async handle(): Promise<void> {
		throw new Error('Scheduled failure.');
	}
}

let generatedDatabase: GeneratedTestDatabase;
let database: Database;

/**
 * Reads all scheduled occurrences from the disposable database.
 *
 * @returns Scheduled occurrences in registration order.
 */
async function occurrences(): Promise<ScheduledOccurrence[]> {
	return await ActiveRecord.withDb(generatedDatabase.db, () => {
		return ScheduledOccurrence.query()
			.orderBy('claimedAt')
			.all();
	});
}

describe('Scheduler SQL occurrence lifecycle', () => {
	beforeAll(async () => {
		generatedDatabase = await createGeneratedTestDatabase('scheduler');
		database = new Database(generatedDatabase.db, {
			reportSchemaDiff: false,
		});
		await database.install(
			QueuedJob,
			FailedJob,
			ScheduledOccurrence,
		);
	});

	beforeEach(async () => {
		ScheduledRecordingJob.handled = 0;
		await ActiveRecord.withDb(generatedDatabase.db, () => {
			return Promise.all([
				ScheduledOccurrence.query().forceDelete(),
				QueuedJob.query().forceDelete(),
				FailedJob.query().forceDelete(),
			]);
		});
	});

	afterAll(async () => {
		await generatedDatabase?.destroy();
	});

	afterEach(() => { vi.useRealTimers(); });

	/** Pins the clock (Date only, so database drivers keep their own timers). */
	function at(iso: string): void {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(iso));
	}

	/** Reads occurrences as compact `minute status` lines. */
	async function runs(): Promise<string[]> {
		return (await occurrences()).map(item => `${item.scheduledFor!.toISOString().slice(11, 16)} ${item.status}`).sort();
	}

	it('keeps one delayed run queued however many processes keep the schedule', async () => {
		at('2026-07-23T00:30:10Z');
		const queue = new Queue(database, { driver: 'database' });
		const first = new Scheduler(database, queue);
		const second = new Scheduler(database, new Queue(database, { driver: 'database' }));
		try {
			first.job(ScheduledRecordingJob).dailyAt('02:00').timezone('Europe/London');
			second.job(ScheduledRecordingJob).dailyAt('02:00').timezone('Europe/London');
			await Promise.all([first.keep(), second.keep(), first.keep()]);
			expect(await runs()).toEqual(['01:00 queued']);
			const queued = await ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.query().all());
			expect(queued).toHaveLength(1);
			const [occurrence] = await ActiveRecord.withDb(generatedDatabase.db, () => ScheduledOccurrence.query().all());
			expect(occurrence!.timing).toBe('Daily at 02:00 Europe/London');
			expect(queued[0]!.payload?.origin).toEqual({ type: 'scheduled-occurrence', id: expect.any(String) });
			// Due at 01:00 UTC (02:00 in London in summer): 29 minutes 50 seconds from now.
			expect(Number(queued[0]!.availableAt) - Math.floor(Date.now() / 1000)).toBe(1790);
			queue.registerJob(ScheduledRecordingJob);
			await expect(queue.workNextJob()).resolves.toBeNull();
		} finally { first.close(); second.close(); }
	});

	it('queues the next run as each run starts, and follows a late run with the next from now', async () => {
		at('2026-09-25T13:45:10Z');
		const queue = new Queue(database, { driver: 'database' });
		const scheduler = new Scheduler(database, queue);
		queue.registerJob(ScheduledRecordingJob);
		try {
			scheduler.job(ScheduledRecordingJob).everyMinute();
			await scheduler.keep();
			at('2026-09-25T13:46:00Z');
			await expect(queue.workNextJob()).resolves.toMatchObject({ status: 'succeeded' });
			expect(await runs()).toEqual(['13:46 succeeded', '13:47 queued']);
			// The app was down from 13:47 to 13:50:30: the late run runs once, then 13:51 waits.
			at('2026-09-25T13:50:30Z');
			await expect(queue.workNextJob()).resolves.toMatchObject({ status: 'succeeded' });
			await scheduler.keep();
			expect(await runs()).toEqual(['13:46 succeeded', '13:47 succeeded', '13:51 queued']);
			expect(ScheduledRecordingJob.handled).toBe(2);
		} finally { scheduler.close(); }
	});

	it('queues a schedule declared after the process started keeping schedules', async () => {
		at('2026-09-25T13:45:10Z');
		const scheduler = new Scheduler(database, new Queue(database, { driver: 'database' }));
		try {
			await scheduler.keep();
			scheduler.register('reports', schedule => { schedule.job(ScheduledRecordingJob).name('hourly').hourly(); });
			await vi.waitFor(async () => expect(await runs()).toEqual(['14:00 queued']));
			expect((await occurrences())[0]!.name).toBe('reports.hourly');
		} finally { scheduler.close(); }
	});

	it('records queue retries and terminal failure of a run queued now', async () => {
		const queue = new Queue(database, { driver: 'database', retryDelaySeconds: 0 });
		const scheduler = new Scheduler(database, queue);
		queue.registerJob(ScheduledFailingJob);
		try {
			scheduler.job(ScheduledFailingJob).dailyAt('05:00');
			const occurrence = await scheduler.runNow('ScheduledFailingJob');
			await expect(queue.workNextJob()).resolves.toMatchObject({ status: 'released' });
			const find = () => ActiveRecord.withDb(generatedDatabase.db, () => ScheduledOccurrence.findOrFail(occurrence.id!));
			expect(await find()).toMatchObject({ status: 'retrying', attempts: 1, lastError: expect.stringContaining('Scheduled failure.') });
			await expect(queue.workNextJob()).resolves.toMatchObject({ status: 'released' });
			await expect(queue.workNextJob()).resolves.toMatchObject({ status: 'failed' });
			expect(await find()).toMatchObject({ status: 'failed', attempts: 3, finishedAt: expect.any(Date) });
			await expect(ActiveRecord.withDb(generatedDatabase.db, () => FailedJob.query().all())).resolves.toHaveLength(1);
			// Starting the run also queued the regular 05:00 run.
			expect((await runs()).filter(line => line === '05:00 queued')).toHaveLength(1);
			await expect(scheduler.runNow('missing')).rejects.toThrow('no schedule named');
		} finally { scheduler.close(); }
	});

	it('cancels waiting runs by job prefix, keeping excepted jobs and runs already started', async () => {
		// Cancelled runs never ran, so their rows go and the same minute can be queued again.
		at('2026-09-25T13:45:10Z');
		const queue = new Queue(database, { driver: 'database' });
		const scheduler = new Scheduler(database, queue);
		queue.registerJob(ScheduledRecordingJob);
		queue.registerJob(ScheduledFailingJob);
		try {
			scheduler.job(ScheduledRecordingJob).hourly();
			scheduler.job(ScheduledFailingJob).hourly();
			await scheduler.keep();
			expect(await scheduler.cancelWaiting('Scheduled', ['ScheduledFailingJob'])).toBe(1);
			expect((await occurrences()).map(item => `${item.jobName} ${item.status}`)).toEqual(['ScheduledFailingJob queued']);
			await expect(ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.query().count())).resolves.toBe(1);
			// A reserved (running) job is not cancelled.
			at('2026-09-25T14:00:00Z');
			const running = await ActiveRecord.withDb(generatedDatabase.db, () => QueuedJob.query().firstOrFail());
			await generatedDatabase.db(QueuedJob.table).where('id', running.id).update({ reserved_at: Math.floor(Date.now() / 1000) });
			expect(await scheduler.cancelWaiting('Scheduled')).toBe(0);
			await scheduler.queueNextRuns('ScheduledRecording');
			expect(await runs()).toEqual(['14:00 queued', '15:00 queued']);
			await expect(scheduler.cancelWaiting(' ')).rejects.toThrow('non-empty');
		} finally { scheduler.close(); }
	});

	it('keeps the schedules queued once the app starts taking jobs, with no scheduler process', async () => {
		const application = new App({ db: generatedDatabase.db, log: { level: 'silent' }, queue: { workerIntervalMs: 100 } });
		try {
			application.queue.registerJob(ScheduledRecordingJob);
			application.scheduler.job(ScheduledRecordingJob).hourly();
			expect(await runs()).toEqual([]);
			const worker = application.queue.startWorker({ queues: ['default'] });
			await vi.waitFor(async () => expect((await runs()).map(line => line.slice(6))).toEqual(['queued']));
			await worker?.stopAndDrain();
		} finally { await application.close(); }
	});

	it('records a run whose job could not be made as failed and reports it', async () => {
		at('2026-09-25T13:45:10Z');
		const log = vi.fn();
		const scheduler = new Scheduler(database, new Queue(database, { driver: 'database' }), log);
		try {
			scheduler.job(() => { throw new Error('Invalid job configuration.'); }).name('broken').hourly();
			await scheduler.keep();
			expect(await runs()).toEqual(['14:00 failed']);
			expect((await occurrences())[0]!.lastError).toContain('Invalid job configuration.');
			expect(log).toHaveBeenCalledWith('The next run of "broken" could not be queued', expect.any(Error));
		} finally { scheduler.close(); }
	});
});
