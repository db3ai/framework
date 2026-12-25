import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { ActiveRecord, Database } from '@db3.ai/app/db';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { FailedJob, JobRunAttempt, JobRunEvent, QueuedJob, RunnableJob } from '@db3.ai/app/queue';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { App } from '@db3.ai/app/server';

const target = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(target.protocol) && target.hostname === '127.0.0.1' && target.pathname === '/db3_app_test',
	'Use the disposable MariaDB fixture on loopback.');
Object.assign(process.env, {
	DATABASE_URL: target.toString(),
	DB_CONNECTION: 'mariadb',
	DB_HOST: target.hostname,
	DB_PORT: target.port || '3306',
	DB_USER: decodeURIComponent(target.username),
	DB_PASSWORD: decodeURIComponent(target.password),
	DB_DATABASE: 'db3_app_test',
	DB_TEST_DATABASE_PREFIX: 'db3_app_test',
	NODE_ENV: 'test',
});
const { recorded: fixture } = JSON.parse(await readFile(new URL('./fixtures/scheduler-v1.json', import.meta.url), 'utf8'));

/** Represents the same retained summary in the three schedule adapters. */
class ScheduledSummary extends RunnableJob {
	static jobName = fixture.job;

	/** Saves the scheduled application's result under the active retained attempt. */
	async handle() {
		await this.checkpoint(run => { run.result = fixture.result; });
	}
}

const storage = await createGeneratedTestDatabase('scheduled_recorded');
let app;
try {
	await new Database(storage.db, { reportSchemaDiff: false }).install(
		ScheduledOccurrence, QueuedJob, FailedJob, RunnableJob, JobRunAttempt, JobRunEvent,
	);
	app = new App({ db: storage.db, log: { level: 'silent' }, queue: { queue: fixture.queue, queueMonitor: false } });
	app.queue.registerJob(ScheduledSummary);
	app.scheduler.job(() => ScheduledSummary.create({
		tenantId: fixture.tenant, trigger: fixture.trigger, input: fixture.input,
	})).name(fixture.schedule).hourly();
	await ActiveRecord.withDb(storage.db, async () => {
		const occurrence = await app.scheduler.runNow(fixture.schedule);
		const linked = await ScheduledOccurrence.findOrFail(occurrence.id);
		const delivery = await QueuedJob.findOrFail(linked.queueJobId);
		const { runId, deliveryKey } = delivery.payload.data;
		assert.deepEqual(delivery.payload.data, { runId, deliveryKey });
		const saved = await RunnableJob.findOrFail(runId);
		assert.equal(saved.status, 'waiting');
		assert.equal(saved.tenantId, fixture.tenant);
		assert.equal(saved.trigger, fixture.trigger);
		assert.deepEqual(saved.input, fixture.input);
		const outcome = await app.queue.workNextJob(fixture.queue);
		assert.equal(outcome?.status, 'succeeded');
		assert.equal(String(outcome.job.id), String(linked.queueJobId));
		const finished = await RunnableJob.findOrFail(runId);
		assert.equal(finished.status, 'completed');
		assert.deepEqual(finished.result, fixture.result);
		assert.equal((await ScheduledOccurrence.findOrFail(occurrence.id)).status, 'succeeded');

		const waiting = await ScheduledOccurrence.where({ name: fixture.schedule, status: 'queued' }).first();
		assert.ok(waiting?.queueJobId, 'The scheduled claim should keep the next occurrence.');
		const successor = await QueuedJob.findOrFail(waiting.queueJobId);
		const successorRun = successor.payload.data.runId;
		await storage.db.raw(`CREATE TRIGGER reject_cancellation_cleanup BEFORE DELETE ON scheduled_occurrences
			FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='reject scheduled occurrence cleanup'`);
		try {
			await assert.rejects(app.scheduler.cancelWaiting(fixture.job), /reject scheduled occurrence cleanup/);
			assert.equal((await RunnableJob.findOrFail(successorRun)).status, 'waiting');
			assert.ok(await QueuedJob.findByPk(waiting.queueJobId));
			assert.ok(await ScheduledOccurrence.findByPk(waiting.id));
		} finally {
			await storage.db.raw('DROP TRIGGER reject_cancellation_cleanup');
		}
		assert.equal(await app.scheduler.cancelWaiting(fixture.job), 1);
		assert.equal(await ScheduledOccurrence.findByPk(waiting.id), null);
		assert.equal(await QueuedJob.findByPk(waiting.queueJobId), null);
		const removed = await RunnableJob.findOrFail(successorRun);
		assert.equal(removed.status, 'cancelled');
		assert.equal(removed.attemptCount, 0);
		assert.deepEqual(removed.input, fixture.input);
		assert.equal((await RunnableJob.findOrFail(runId)).status, 'completed');
	});
	console.log('TypeScript scheduler completed a retained summary and atomically cancelled its waiting successor.');
} finally {
	try { await app?.close(); } finally { await storage.destroy(); }
}
