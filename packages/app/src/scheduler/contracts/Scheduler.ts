import type { QueueableJobContract as QueueableJob } from '../../queue';

/**
 * Supported scheduled task kinds.
 */
export type ScheduledTaskKind = 'job';

/**
 * Durable lifecycle states recorded for one scheduled occurrence.
 */
export type ScheduledOccurrenceStatus =
	| 'claimed'
	| 'queued'
	| 'running'
	| 'retrying'
	| 'deferred'
	| 'succeeded'
	| 'failed';

/**
 * Daily frequency interpreted in the configured timezone.
 */
export interface DailyScheduleFrequency {
	/** Frequency discriminator. */
	type: 'daily';
	/** Local wall-clock time in 24-hour HH:mm format. */
	time: string;
}

/** Runs on each UTC minute divisible by interval (default 1). */
export interface MinuteScheduleFrequency {
	type: 'minute';
	/** Minutes between runs; divides 60 so runs land on the same clock minutes every hour. */
	interval?: number;
}

/** Supported calendar frequencies; durable claims remain scoped to UTC minutes. */
export type ScheduleFrequency = DailyScheduleFrequency | MinuteScheduleFrequency | HourlyScheduleFrequency;

/** Runs at minute zero of each UTC hour, independent of local daylight-saving changes. */
export interface HourlyScheduleFrequency {
	type: 'hourly';
}

/**
 * Normalized public description of one registered schedule.
 */
export interface ScheduledTaskDefinition {
	/** App or other runtime group that owns this registration; absent for host declarations. */
	owner?: string;
	/** Stable task name used for deduplication and history. */
	name: string;
	/** Always `job`: every scheduled run is a queue job. */
	kind: ScheduledTaskKind;
	/** Minute/hour cadence or daily local wall-clock time. */
	frequency: ScheduleFrequency;
	/** IANA timezone used to interpret the frequency. */
	timezone: string;
	/** Durable queue job name when known without invoking a factory. */
	jobName?: string;
	/** The timing in words, such as "Daily at 05:00 UTC"; each run records it. */
	timing: string;
}

/**
 * Zero-argument QueueableJob class accepted directly by Scheduler.job().
 *
 * Jobs with constructor parameters must use a fresh-job factory instead.
 */
export interface ScheduledJobClass {
	/** Runtime class name used as the default durable schedule and queue name. */
	readonly name: string;
	/** Optional stable queue job name override. */
	readonly jobName?: string;
	/** Creates a fresh job without runtime constructor dependencies. */
	new(): QueueableJob;
	/**
	 * Rehydrates a queued instance from persisted job data.
	 *
	 * @param data - JSON-safe queue payload.
	 * @returns Rehydrated job instance.
	 */
	fromJSON(data: Record<string, unknown>): QueueableJob | Promise<QueueableJob>;
}

/**
 * Zero-argument class or fresh-job factory accepted by Scheduler.job().
 */
export type ScheduledJobSource =
	| ScheduledJobClass
	| (() => QueueableJob);
