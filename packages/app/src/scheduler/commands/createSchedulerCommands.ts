import type { CliCommand } from '../../cli';
import { ActiveRecord } from '../../db';
import { SCHEDULED_OCCURRENCE_STATUSES } from '../constants';
import type { ScheduledOccurrenceStatus } from '../contracts';
import { ScheduledOccurrence } from '../ScheduledOccurrence';

/** Commands to inspect schedules and queue work through the application's durable scheduler. */
export function createSchedulerCommands(): CliCommand[] {
	return [
		{ name: 'scheduler:list', description: 'List the application schedules.',
			/** Lists registered definitions without queueing anything. */
			async run(context) {
				const application = await context.prepareApp();
				for (const definition of application.scheduler.definitions()) context.write(`${definition.name}\t${definition.timing}${definition.jobName ? `\t${definition.jobName}` : ''}`);
			},
		},
		{ name: 'scheduler:keep', description: 'Queue the next declared occurrences and exit.',
			/** Reconciles the durable queue without starting job admission or a web listener. */
			async run(context) {
				const application = await context.prepareApp();
				await application.scheduler.keepOnce();
				context.write('[scheduler] Reconciled scheduled work.');
			},
		},
		{ name: 'scheduler:run', description: 'Queue one run of a schedule now, beside its regular runs.', arguments: [{ name: 'name', required: true }],
			/** Queues the run; a worker performs it. */
			async run(context) {
				const application = await context.prepareApp();
				const occurrence = await application.scheduler.runNow(context.args[0]!);
				context.write(`[scheduler] Queued ${occurrence.name} (${occurrence.id}).`);
			},
		},
		{ name: 'scheduler:history', description: 'Read recent scheduled runs.', options: [
			{ name: 'limit', type: 'number', integer: true, min: 1, max: 200, default: 25, description: 'Maximum runs to return.' },
			{ name: 'status', type: 'string', description: `Filter by status: ${SCHEDULED_OCCURRENCE_STATUSES.join(', ')}.` },
		],
			/** Reads retained runs, newest first. */
			async run(context) {
				const application = await context.prepareApp();
				const status = context.options.status as string | undefined;
				if (status && !SCHEDULED_OCCURRENCE_STATUSES.includes(status as ScheduledOccurrenceStatus)) throw new Error(`Unknown scheduler status "${status}".`);
				const occurrences = await ActiveRecord.withDb(application.db.knex, () => {
					let query = ScheduledOccurrence.query().orderBy('scheduledFor', 'desc').limit(Number(context.options.limit ?? 25));
					if (status) query = query.where('status', status);
					return query.all();
				});
				if (!occurrences.length) context.write('[scheduler] No scheduled runs found.');
				for (const occurrence of occurrences) {
					context.write([occurrence.scheduledFor?.toISOString() ?? '-', occurrence.name ?? '-', occurrence.status ?? '-', occurrence.queueJobId ?? '-', occurrence.attempts ?? 0, occurrence.lastError?.split('\n', 1)[0] ?? '-'].join('\t'));
				}
			},
		},
	];
}
