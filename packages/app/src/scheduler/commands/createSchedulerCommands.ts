import type { CliCommand } from '../../cli';
import { SCHEDULED_OCCURRENCE_STATUSES } from '../constants';
import type { ScheduledOccurrenceStatus, ScheduledTaskDefinition } from '../contracts';
import { ScheduledOccurrence } from '../ScheduledOccurrence';

/**
 * Commands to read and run the app's schedules. There is no scheduler process to start:
 * any process that takes queue jobs keeps the schedules queued.
 */
export function createSchedulerCommands(): CliCommand[] {
	return [
		{ name: 'scheduler:list', description: 'List the application schedules.',
			/** Lists registered definitions without queueing anything. */
			async run(context) {
				const application = await context.prepareApp();
				for (const definition of application.scheduler.definitions()) context.write(`${definition.name}\t${describeFrequency(definition)}\t${definition.timezone}${definition.jobName ? `\t${definition.jobName}` : ''}`);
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
				await context.prepareApp();
				const status = context.options.status as string | undefined;
				if (status && !SCHEDULED_OCCURRENCE_STATUSES.includes(status as ScheduledOccurrenceStatus)) throw new Error(`Unknown scheduler status "${status}".`);
				let query = ScheduledOccurrence.query().orderBy('scheduledFor', 'desc').limit(Number(context.options.limit ?? 25));
				if (status) query = query.where('status', status);
				const occurrences = await query.all();
				if (!occurrences.length) context.write('[scheduler] No scheduled runs found.');
				for (const occurrence of occurrences) {
					context.write([occurrence.scheduledFor?.toISOString() ?? '-', occurrence.name ?? '-', occurrence.status ?? '-', occurrence.queueJobId ?? '-', occurrence.attempts ?? 0, occurrence.lastError?.split('\n', 1)[0] ?? '-'].join('\t'));
				}
			},
		},
	];
}

/** Reads a schedule's cadence as words. */
function describeFrequency(definition: ScheduledTaskDefinition): string {
	const frequency = definition.frequency;
	if (frequency.type === 'minute') return frequency.interval ? `every ${frequency.interval} minutes` : 'every minute';
	if (frequency.type === 'hourly') return 'hourly (UTC)';
	return `daily at ${frequency.time}`;
}
