import { ulid } from '@db3.ai/pure';
import { NotificationDeliveryRecord } from './NotificationDeliveryRecord';

const DAY_MS = 86_400_000;
const BATCH = 500;

/**
 * Deletes logged deliveries older than `days`, except held ones still waiting. IDs are
 * ULIDs, so age is a primary-key range. Schedule it like `pruneJobRuns`.
 *
 * @returns Number of rows deleted.
 */
export async function pruneNotificationDeliveries(days: number, now = new Date()): Promise<number> {
	if (!Number.isFinite(days) || days < 1) throw new Error('Notification delivery retention must be at least one day.');
	const cutoff = ulid(new Date(now.getTime() - days * DAY_MS)).slice(0, 10) + '0'.repeat(16);
	let deleted = 0;
	for (;;) {
		const rows = await NotificationDeliveryRecord.query().where('id', '<', cutoff).whereIn('status', ['sending', 'sent', 'failed', 'skipped']).orderBy('id').limit(BATCH).all();
		if (!rows.length) return deleted;
		deleted += await NotificationDeliveryRecord.query().whereIn('id', rows.map((row: NotificationDeliveryRecord) => row.id)).delete();
		if (rows.length < BATCH) return deleted;
	}
}
