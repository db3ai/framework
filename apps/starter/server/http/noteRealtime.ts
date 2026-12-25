import type { App } from '@db3.ai/app';
import { defineChannel, defineWebSocket } from '@db3.ai/app/websocket';
import type { FastifyInstance } from 'fastify';
import { Note } from '../models/Note';

/** Exact endpoint for the viewer's local tab count and trusted account group. */
export const notesSessionPath = '/ws/notes/session';

/** Private worker publication path, registered only when a service credential is configured. */
export const notesPublishPath = '/_internal/realtime/publish';

/** Mounts owner and resource channels using the same access rule as the Notes API. */
export function noteRealtimeEndpoint(application: App) {
	return defineWebSocket({
		channels: [
			defineChannel('notes:{ownerId}', {
				/** Allows the current account to see invalidations of its own note collection. */
				authorize: ({ userId, params }) => userId === params.ownerId,
			}),
			defineChannel('note:{noteId}', {
				/** Checks current ownership, including deletion, before every resource event. */
				async authorize({ userId, params }) {
					if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(params.noteId ?? '')) return false;
					return Boolean(await Note.where({ owner: userId, id: params.noteId }).first());
				},
			}),
			defineChannel('ai:conversation:{conversationId}:{view}', {
				/** Uses the same fresh note and session authorization as the saved snapshot. */
				async authorize({ userId, params }) {
					const { conversationId, view } = params;
					if (!userId || typeof conversationId !== 'string' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(conversationId) ||
						(view !== 'conversation' && view !== 'status')) return false;
					return application.ai.conversations.authorized({ userId }, conversationId, view);
				},
			}),
		],
	});
}

/** Mounts a trusted account group and projects only the viewer's local connection count. */
export function noteSessionEndpoint(application: App) {
	return defineWebSocket({
		/** Joins with server-derived identity and keeps presence scoped to the recipient. */
		async open(context) {
			if (!context.userId) return;
			const { userId, signal } = context;
			const sockets = application.webSockets;
			sockets.channels.join('notes-session:' + userId, context);
			let last = 0;
			let sending = false;
			/** Reads the current count without emitting unrelated accounts' presence changes. */
			async function changed() {
				if (sending) return;
				sending = true;
				try {
					while (!signal.aborted) {
						const user = sockets.presence(notesSessionPath).find(item => item.userId === userId);
						if (!user || user.connections === last) return;
						last = user.connections;
						if (!await context.send({ type: 'presence', users: [user] })) return;
					}
				} finally {
					sending = false;
				}
			}
			const unsubscribe = sockets.onPresence(notesSessionPath, changed);
			signal.addEventListener('abort', unsubscribe, { once: true });
			await changed();
		},
	});
}

/** Identifies a committed note and the account that owns it. */
export class NoteCreated {
	/** Records the owner and identifier for authorized downstream listeners. */
	constructor(readonly ownerId: string, readonly noteId: string) {}
}

/** Publishes committed note creations for the lifetime of the running web role. */
export function registerNoteEvents(server: FastifyInstance, application: App): void {
	let removeListener: (() => void) | undefined;
	server.addHook('onReady', async () => {
		removeListener = application.events.listen(NoteCreated, event => publishNoteChange(application, event.ownerId, event.noteId, 'created'));
	});
	server.addHook('onClose', async () => {
		removeListener?.();
	});
}

/** Sends small invalidations after the record commits, including a resource access recheck on deletion. */
export async function publishNoteChange(application: App, owner: string, noteId: string, operation: 'created' | 'updated' | 'deleted') {
	const data = { noteId, operation };
	try {
		await Promise.all([
			application.webSockets.channel('notes:' + owner).publish('changed', data),
			application.webSockets.channel('note:' + noteId).publish('changed', data),
			application.webSockets.channels.publish('notes-session:' + owner, { type: 'notes.changed', data }),
		]);
	} catch {
		application.log.logger.warn('Could not publish committed Notes change');
	}
}
