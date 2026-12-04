import type { ScheduledJob } from '../ScheduledJob';
import type { ScheduledJobSource, ScheduledTaskDefinition } from './Scheduler';

/** Fluent declaration surface shared by the host scheduler and app-owned schedule.ts files. */
export interface Schedule {
	/** Declares a job that runs on the queue at the declared times. */
	job(source: ScheduledJobSource): ScheduledJob;
}

/** Ownership handle for one group's registrations. Closing removes only that group. */
export interface ScheduleRegistration {
	/** Browser-safe definitions, including the owning app identifier. */
	definitions: ScheduledTaskDefinition[];
	/** Idempotently removes the group's runtime definitions. Durable history remains. */
	close(): void;
}

/** Wraps queueing one run, including its claim and dispatch, in the owner's lifecycle gate. */
export type ScheduleRunner = (operation: () => Promise<void>) => Promise<void>;
