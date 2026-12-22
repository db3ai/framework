import type { Database } from '../db';
import type { JobEnvelope } from './contracts';
import { RunnableJob } from './RunnableJob';

/** Exact retained identity carried by a durable queue delivery. */
export interface SavedRunReference {
	jobType: string;
	runId: string;
	deliveryKey: string;
}

/** Reads only the portable run reference without interpreting application data as a stored run. */
export function savedRunReference(envelope: Pick<JobEnvelope, 'job' | 'data'> | null): SavedRunReference | undefined {
	const data = envelope?.data as Record<string, unknown> | null | undefined;
	if (!envelope || typeof data?.runId !== 'string' || typeof data.deliveryKey !== 'string' ||
		data.runId.length !== 26 || ![26, 36].includes(data.deliveryKey.length)) return;
	return { jobType: envelope.job, runId: data.runId, deliveryKey: data.deliveryKey };
}

/** Validates the persisted Redis receipt before retrying the SQL cancellation. */
export function parseCancellationReceipt(raw: string): SavedRunReference {
	const data = JSON.parse(raw) as Record<string, unknown> | null;
	const reference = typeof data?.jobType === 'string' ? savedRunReference({ job: data.jobType, data }) : undefined;
	if (!reference) throw new Error('Invalid recorded queue cancellation receipt.');
	return reference;
}

/** Settles a waiting delivery's exact generation within the supplied transaction. */
export async function cancelSavedRun(transaction: Database, reference: SavedRunReference): Promise<void> {
	const table = RunnableJob.table;
	if (!(await transaction.knex.schema.hasTable(table))) return;
	const current = await transaction.knex(table).select('job_type', 'delivery_key', 'status', 'lease_token', 'cancel_requested_at')
		.where('id', reference.runId).forUpdate().first();
	if (current?.job_type !== reference.jobType || current.delivery_key !== reference.deliveryKey ||
		current.status !== 'waiting' || current.lease_token !== null) return;
	const now = new Date();
	await transaction.knex(table).where({ id: reference.runId }).update({
		status: 'cancelled', error: 'Cancelled by the operator.', completed_at: now, updated_at: now,
		cancel_requested_at: current.cancel_requested_at ?? now,
	});
}
