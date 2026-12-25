import { ulid } from '@db3.ai/pure';
import { RunnableJob } from './RunnableJob';
import { JobRunAttempt } from './JobRunAttempt';
import { JobRunEvent } from './JobRunEvent';
import { ActiveRecord } from '../db/ActiveRecord';

/** How long finished runs are kept. Waiting, running and blocked runs are never pruned. */
export interface JobRunRetention {
	/** Days to keep completed and cancelled runs. */
	completedDays: number;
	/** Days to keep failed runs, usually longer so failures can be investigated. */
	failedDays: number;
	/** Shorter or longer completed/cancelled windows for specific job types, e.g. every-minute schedules. */
	jobTypes?: Record<string, number>;
}

/** Framework default: a month of history, a quarter for failures. */
export const DEFAULT_JOB_RUN_RETENTION: JobRunRetention = { completedDays: 30, failedDays: 90 };

const DAY_MS = 86_400_000;
const BATCH = 500;
const completed = ['completed', 'cancelled'];

/** Eligible rows and the exclusive creation-time limit for one retention window. */
interface PruneScope {
	statuses: string[];
	cutoff: string;
	filter?: (query: ReturnType<typeof runs>) => ReturnType<typeof runs>;
}

/**
 * Deletes finished job runs older than their retention window, with their attempts and events.
 * Run IDs are ULIDs, so age is a primary-key range and no created_at index is needed. Works in
 * small batches so it never holds long locks. Child runs are judged on their own age and status.
 *
 * @param retention - Windows to apply; defaults to DEFAULT_JOB_RUN_RETENTION.
 * @param now - Clock used for the cutoffs.
 * @returns Number of runs deleted.
 */
export async function pruneJobRuns(retention: JobRunRetention = DEFAULT_JOB_RUN_RETENTION, now = new Date()): Promise<number> {
	const overrides = Object.entries(retention.jobTypes ?? {});
	const named = overrides.map(([jobType]) => jobType);
	const scopes: PruneScope[] = [
		{ statuses: completed, cutoff: cutoffId(now, retention.completedDays), filter: named.length ? query => query.whereNotIn('job_type', named) : undefined },
		...overrides.map(([jobType, days]): PruneScope => ({
			statuses: completed,
			cutoff: cutoffId(now, days),
			filter: query => query.where('job_type', jobType),
		})),
		{ statuses: ['failed'], cutoff: cutoffId(now, retention.failedDays) },
	];
	let deleted = 0;
	for (const scope of scopes) {
		for (;;) {
			const batch = await pruneBatch(scope);
			deleted += batch;
			if (batch < BATCH) break;
		}
	}
	return deleted;
}

/** Deletes one bounded group whose status and ID still match the retention window. */
function pruneBatch({ statuses, cutoff, filter }: PruneScope): Promise<number> {
	// Lock matching runs so cleaners cannot count the same run. If any delete
	// fails, the retained run must keep both its attempts and its events.
	return RunnableJob.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
		const query = runs();
		const rows: Array<{ id: string }> = await (filter ? filter(query) : query)
			.select('id').whereIn('status', statuses).where('id', '<', cutoff).orderBy('id').limit(BATCH).forUpdate();
		if (rows.length === 0) return 0;
		const ids = rows.map(row => row.id);
		await JobRunEvent.query().whereIn('runId', ids).forceDelete();
		await JobRunAttempt.query().whereIn('runId', ids).forceDelete();
		return RunnableJob.query().whereIn('id', ids).forceDelete();
	}));
}

/** Validates a window and returns the first ULID in the retained interval. */
function cutoffId(now: Date, days: number): string {
	if (!Number.isFinite(days) || days < 1) throw new Error('Job run retention must be at least one day.');
	const at = new Date(now.getTime() - days * DAY_MS);
	return ulid(at).slice(0, 10) + '0'.repeat(16);
}

/** Returns the history query without model projection aliases. */
function runs() {
	return RunnableJob.query().toKnex().clear('select');
}
