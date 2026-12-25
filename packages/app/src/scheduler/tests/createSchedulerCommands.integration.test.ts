import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Cli } from '@db3.ai/app/cli';
import { App } from '@db3.ai/app/server';
import { ActiveRecord, Database } from '@db3.ai/app/db';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { QueuedJob, FailedJob, QueueableJob } from '@db3.ai/app/queue';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { createSchedulerCommands } from '@db3.ai/app/scheduler/commands';

/** Real app whose resource lifecycle is observed across invocations. */
class CliSchedulerApp extends App {
	closed = 0;
	/** Keeps fixture SQL alive while releasing the invocation's real framework resources. */
	override async close(): Promise<void> { await super.close(); this.closed++; }
}

/** No-op maintenance job declared by the test app. */
class MaintenanceJob extends QueueableJob {
	static readonly jobName: string = 'cli-maintenance';
	/** Creates the job with an empty payload. */
	constructor() { super({}); }
	/** Does nothing. */
	async handle(): Promise<void> {}
}

describe('shared scheduler CLI with SQL', () => {
	let generated: GeneratedTestDatabase;
	let instances: CliSchedulerApp[] = [];
	let output: string[] = [];
	beforeAll(async () => {
		generated = await createGeneratedTestDatabase('cli_scheduler');
		await new Database(generated.db, { reportSchemaDiff: false }).install(QueuedJob, FailedJob, ScheduledOccurrence);
	});
	beforeEach(async () => {
		instances = [];
		output = [];
		await ActiveRecord.withDb(generated.db, async () => { await ScheduledOccurrence.query().forceDelete(); await QueuedJob.query().forceDelete(); });
	});
	afterAll(async () => { await generated?.destroy(); });

	/** Uses a real schedule definition and the disposable database. */
	function runner(prepareApp: (application: App) => void = defaultSchedule, queue?: string): Cli {
		return new Cli({
			/** Creates an invocation's runtime with the disposable database. */
			createApp() { const instance = new CliSchedulerApp({ db: generated.db, log: { level: 'silent' }, queue: { queue } }); instances.push(instance); return instance; },
			prepareApp,
			commands: createSchedulerCommands(),
		}, { write(message) { output.push(message); }, writeError(message) { throw new Error(message); } });
	}

	/** Declares the default schedule without queueing anything. */
	function defaultSchedule(application: App): void {
		application.queue.registerJob(MaintenanceJob);
		application.scheduler.job(MaintenanceJob).everyMinute();
	}

	it('lists schedules, queues a run now and reads its history', async () => {
		expect(await runner().run(['scheduler:list'])).toBe(0);
		expect(output.at(-1)).toBe('cli-maintenance\tEvery minute\tcli-maintenance');
		expect(await runner().run(['scheduler:run', 'cli-maintenance'])).toBe(0);
		expect(output.at(-1)).toMatch(/^\[scheduler\] Queued cli-maintenance/);
		expect(await runner().run(['scheduler:history', '--limit', '1', '--status=queued'])).toBe(0);
		expect(output.at(-1)).toMatch(/\tcli-maintenance\tqueued\t/);
		await ActiveRecord.withDb(generated.db, async () => {
			expect(await ScheduledOccurrence.query().count()).toBe(1);
			expect(await QueuedJob.query().count()).toBe(1);
		});
		expect(instances.map(instance => instance.closed)).toEqual([1, 1, 1]);
	});

	it('refuses an unknown status and has no scheduler process command', async () => {
		await expect(runner().run(['scheduler:history', '--status=sleeping'])).rejects.toThrow('Unknown scheduler status');
		await expect(runner().run(['scheduler'])).rejects.toThrow();
	});

	it('matches the shared operator and waiting-run maintenance contract', async () => {
		const { operations: fixture } = JSON.parse(readFileSync(
			new URL('../../../../../contracts/fixtures/scheduler-v1.json', import.meta.url), 'utf8',
		)) as {
			operations: {
				schedule: string;
				job: string;
				keepSchedule: string;
				keepJob: string;
				prefix: string;
				nonmatchingPrefix: string;
				timing: string;
				queue: string;
				error: string;
				unknownStatus: string;
				historyLimit: number;
			};
		};
		let hold = false;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();

		/** Test job with a real release on failure and a controllable active attempt. */
		class SummaryJob extends MaintenanceJob {
			static override readonly jobName: string = fixture.job;

			/** Holds an application attempt until cancellation has been checked. */
			override async handle(): Promise<void> {
				if (!hold) throw new Error(`${fixture.error}\nsecond line`);
				entered.resolve();
				await release.promise;
			}
		}

		/** Job retained by the maintenance exception. */
		class RetainedJob extends MaintenanceJob {
			static override readonly jobName: string = fixture.keepJob;
		}

		/** Registers the same app's job catalogue in both worker and CLI processes. */
		function declare(application: App): void {
			application.queue.registerJob(SummaryJob);
			application.queue.registerJob(RetainedJob);
			application.scheduler.job(RetainedJob).name(fixture.keepSchedule).hourly();
			application.scheduler.job(SummaryJob).name(fixture.schedule).hourly();
		}

		/** Reads scheduler receipts without starting or advancing any work. */
		function receipts(): Promise<ScheduledOccurrence[]> {
			return ActiveRecord.withDb(generated.db, () => ScheduledOccurrence.query().all());
		}

		const console = runner(declare, fixture.queue);
		expect(await console.run(['scheduler:list'])).toBe(0);
		expect(output).toEqual([
			[fixture.keepSchedule, fixture.timing, fixture.keepJob].join('\t'),
			[fixture.schedule, fixture.timing, fixture.job].join('\t'),
		]);
		expect(await receipts()).toHaveLength(0);
		await expect(console.run(['scheduler:history', `--status=${fixture.unknownStatus}`])).rejects.toThrow();
		await expect(console.run(['scheduler:history', '--limit', '201'])).rejects.toThrow();
		await expect(console.run(['scheduler:run', 'notes.missing'])).rejects.toThrow();
		expect(await console.run(['scheduler:run', fixture.schedule])).toBe(0);
		const [manual] = await receipts();
		expect(manual).toMatchObject({ name: fixture.schedule, status: 'queued' });
		expect(output.at(-1)).toContain(String(manual!.id));

		const worker = new CliSchedulerApp({ db: generated.db, log: { level: 'silent' }, queue: { queue: fixture.queue, retryDelaySeconds: 60 } });
		let running: ReturnType<App['queue']['workNextJob']> | undefined;
		try {
			declare(worker);
			await expect(worker.queue.workNextJob()).resolves.toMatchObject({ status: 'released' });
			expect(await console.run(['scheduler:history', '--limit', String(fixture.historyLimit), '--status=retrying'])).toBe(0);
			const fields = output.at(-1)!.split('\t');
			expect(fields.slice(1, 5)).toEqual([fixture.schedule, 'retrying', String(manual!.queueJobId), '1']);
			expect(fields[5]).toContain(fixture.error);
			expect(fields[5]).not.toContain('second line');
			await worker.scheduler.keep();
			const pending = await worker.scheduler.runNow(fixture.schedule);
			hold = true;
			running = worker.queue.workNextJob();
			await Promise.race([entered.promise, running.then(() => { throw new Error('Expected a live scheduler attempt.'); })]);
			const ordinary = await worker.queue.dispatch(new SummaryJob());
			expect(await worker.scheduler.cancelWaiting(fixture.nonmatchingPrefix)).toBe(0);
			expect(await worker.scheduler.cancelWaiting(fixture.prefix, [fixture.keepJob])).toBe(1);
			expect((await receipts()).filter(run => run.status === 'queued').map(run => run.name)).toEqual([fixture.keepSchedule]);
			expect((await receipts()).find(run => run.id === pending.id)?.status).toBe('running');
			expect((await receipts()).find(run => run.id === manual!.id)?.status).toBe('retrying');
			const accepted = await ActiveRecord.withDb(generated.db, () => QueuedJob.findByPk(ordinary));
			expect(accepted).toBeTruthy();
			await worker.scheduler.queueNextRuns(fixture.job);
			expect((await receipts()).some(run => run.name === fixture.schedule && run.status === 'queued')).toBe(true);
		} finally {
			release.resolve();
			await running;
			await worker.close();
		}
	});
});
