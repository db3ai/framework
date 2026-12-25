import type { QueueSelection } from '@db3.ai/app/queue';
import { notesPreviewQueue } from '../http/notePreviews';

/** Shares the checked-in worker selections between the Notes host and its console. */
export const notesWorkerPools: Record<string, QueueSelection> = {
	previews: { queues: [notesPreviewQueue], concurrency: 2, intervalMs: 300, stagger: true },
	'preview-repair': { queues: ['notes-repair'], intervalMs: 800 },
	summaries: { queues: ['notes-scheduled'], concurrency: 2, intervalMs: 300, stagger: true },
	'summary-repair': { queues: ['notes-summary-repair'], intervalMs: 800 },
};
