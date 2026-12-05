import { ulid } from '@db3.ai/pure';
import { NotificationRecord } from './NotificationRecord';

const DAY_MS = 86_400_000;
const BATCH = 500;

/**
 * Deletes notification history older than `days`, except held sends still waiting. IDs
 * are ULIDs, so age is a primary-key range. Schedule it like `pruneJobRuns`.
 *
 * @returns Number of rows deleted.
 */
export function pruneNotifications(days: number, now = new Date()): Promise<number> {
	if (!Number.isFinite(days) || days < 1) return Promise.reject(new Error('Notification retention must be at least one day.'));
	return pruneBefore(cutoffId(days, now));
}

/** Deletes finished rows with ids below the cutoff, in batches. */
async function pruneBefore(cutoff: string): Promise<number> {
	let deleted = 0;
	for (;;) {
		const rows = await NotificationRecord.query().where('id', '<', cutoff).whereIn('status', ['sending', 'sent', 'failed', 'skipped']).orderBy('id').limit(BATCH).all();
		if (!rows.length) return deleted;
		deleted += await NotificationRecord.query().whereIn('id', rows.map((row: NotificationRecord) => row.id)).delete();
		if (rows.length < BATCH) return deleted;
	}
}

/** Lowest-sorting ULID `days` before `now`; every id below it was created earlier. */
function cutoffId(days: number, now: Date): string {
	return ulid(new Date(now.getTime() - days * DAY_MS)).slice(0, 10) + '0'.repeat(16);
}
