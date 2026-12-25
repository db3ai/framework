import type { App } from '@db3.ai/app';
import { Note } from './Note';

/** Builds the private count key from the authenticated identity. */
function noteCountKey(owner: string): string {
	return `notes:v1:${owner}:count`;
}

/** Reads the owner's note total independently of paging. Cache loaders share one SQL read. */
export async function noteStats(application: App, owner: string): Promise<{ count: number }> {
	return application.cache.getOrSet(noteCountKey(owner), async () => ({
		count: await Note.where('owner', owner).count(),
	}), {
		ttl: ({ count }) => count === 0 ? 5_000 : 30_000,
		refreshThreshold: ({ count }) => count === 0 ? 0 : 2_000,
	});
}

/** Expires the cached count after a committed create or delete. */
export async function forgetNoteStats(application: App, owner: string): Promise<void> {
	try {
		await application.cache.forget(noteCountKey(owner));
	} catch {
		application.log.logger.warn('Could not invalidate the Notes count cache.');
	}
}
