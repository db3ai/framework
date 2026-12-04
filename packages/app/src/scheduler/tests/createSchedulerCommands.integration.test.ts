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
	static readonly jobName = 'cli-maintenance';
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
	function runner(): Cli {
		return new Cli({
			/** Creates an invocation's runtime with the disposable database. */
			createApp() { const instance = new CliSchedulerApp({ db: generated.db, log: { level: 'silent' } }); instances.push(instance); return instance; },
			/** Declares the schedule without queueing anything. */
			prepareApp(application) { application.queue.registerJob(MaintenanceJob); application.scheduler.job(MaintenanceJob).everyMinute(); },
			commands: createSchedulerCommands(),
		}, { write(message) { output.push(message); }, writeError(message) { throw new Error(message); } });
	}

	it('lists schedules, queues a run now and reads its history', async () => {
		expect(await runner().run(['scheduler:list'])).toBe(0);
		expect(output.at(-1)).toBe('cli-maintenance\tevery minute\tUTC\tcli-maintenance');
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
});
