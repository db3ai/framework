import type { JobEnvelope } from './contracts';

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
