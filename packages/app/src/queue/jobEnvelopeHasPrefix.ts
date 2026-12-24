import type { SerializedQueuedJob } from './contracts';

/**
 * Checks active work and nested chained continuations without inspecting application-owned payload data.
 * Jobs named in `except` don't count, so an upgrade can leave the jobs its new version still runs.
 */
export function jobEnvelopeHasPrefix(envelope: Pick<SerializedQueuedJob, 'job' | 'chained'>, prefix: string, except: readonly string[] = []): boolean {
	return (envelope.job.startsWith(prefix) && !except.includes(envelope.job)) || Boolean(envelope.chained?.some(job => jobEnvelopeHasPrefix(job, prefix, except)));
}
