import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { FailedJob, QueuedJob } from '@db3.ai/app/queue';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { App } from '@db3.ai/app/server';
import { registerDailySummary } from './registerDailySummary';

/**
 * Keeps a daily schedule queued, runs it once now and checks that only one next run waits.
 *
 * This isolated lab owns its schema and files. It does not wait for 09:00: `keep()` queues
 * the next 09:00 run as a delayed job, and `runNow()` queues one run for the worker now.
 *
 * @returns Stable scheduling, processing and history observations.
 */
export async function runDailySummary() {
	const root = await mkdtemp(join(tmpdir(), 'db3-scheduler-guide-'));
	try {
		const database = await createGeneratedTestDatabase('scheduler_guide');
		const application = new App({ db: database.db, storage: { disks: { local: { driver: 'local', root } } } });
		try {
			await application.db.install(QueuedJob, FailedJob, ScheduledOccurrence);
			registerDailySummary();
			// Starting a worker calls keep() for you; two processes doing it still queue one run.
			await application.scheduler.keep();
			await application.scheduler.keep();
			const next = await ScheduledOccurrence.where({ name: 'write-daily-summary', status: 'queued' }).all();
			await application.scheduler.runNow('write-daily-summary');
			const processed = await application.queue.workNextJob();
			if (!processed) throw new Error('The scheduled job was not available to the worker.');
			const ran = await ScheduledOccurrence.where({ name: 'write-daily-summary', status: 'succeeded' }).firstOrFail();
			return {
				waiting: next.length,
				nextAt: next[0]!.scheduledFor!.toISOString().slice(11, 16),
				processed: processed.status,
				ranStatus: ran.status,
				text: await application.storage.readToString('reports/latest.txt'),
				stillWaiting: await ScheduledOccurrence.where({ name: 'write-daily-summary', status: 'queued' }).count(),
			};
		} finally {
			try { await application.close(); } finally { await database.destroy(); }
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	console.log(JSON.stringify(await runDailySummary(), null, 2));
}
