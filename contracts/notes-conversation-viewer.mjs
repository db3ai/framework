import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createAgentConversation, createAgentConversationHttp } from '@db3.ai/app/ai/client';
import { WebSocketClient } from '@db3.ai/app/websocket/client';
import { bounded } from './notes-process-fixture.mjs';

/** Observes the exact framework channel through its standard reconnecting WebSocket client. */
export function createNotesSocket(origin, cookie, id, view, onUpdate) {
	const sockets = new Set();
	const name = `ai:conversation:${id}:${view}`;
	let subscribed = Promise.withResolvers();
	const denied = Promise.withResolvers();
	let handlers;
	let subscriptions = 0;
	const socket = new WebSocketClient({
		url: origin.replace(/^http/, 'ws') + '/ws/notes', auth: 'cookie', maxReconnectDelayMs: 50,
		/** Opens an owned cookie-authenticated connection exactly like a private Notes page. */
		createSocket(url) {
			const connection = new WebSocket(url, { origin, headers: { Cookie: cookie } });
			sockets.add(connection);
			connection.once('close', () => sockets.delete(connection));
			return connection;
		},
		/** Refreshes the viewer on each authorized subscription, including after web replacement. */
		onSubscribed(channel) {
			if (channel === name) {
				subscriptions++;
				handlers?.subscribed();
				subscribed.resolve();
				subscribed = Promise.withResolvers();
			}
		},
		/** Clears the scoped viewer if the current permission no longer holds. */
		onChannelDenied(channel) {
			if (channel === name) {
				handlers?.denied();
				denied.resolve();
			}
		},
		/** Maps transport failure to viewer state without changing its durable run. */
		onState(state) {
			if (state === 'denied') handlers?.denied();
			else handlers?.connection(state === 'closed' || state === 'reconnecting' ? 'disconnected' : state);
		},
	});
	const release = socket.channel(name).on('updates', frame => {
		onUpdate?.(frame);
		handlers?.update(frame);
	});
	return {
		subscribed: subscribed.promise, denied: denied.promise,
		get subscriptions() { return subscriptions; },
		/** Waits for an explicit server acknowledgement of a particular reattachment. */
		async waitForSubscription(count) {
			while (subscriptions < count) await bounded(subscribed.promise, 8_000, 'Notes channel reattachment');
		},
		/** Starts the shared socket only after the caller has registered its subscriptions. */
		connect() { socket.connect(); },
		/** Binds an actual framework viewer to the fixture's shared connection. */
		attach(callbacks) { handlers = callbacks; socket.connect(); return () => { handlers = undefined; }; },
		/** Releases only this fixture's sockets and cancels its reconnect timer. */
		async close() {
			release();
			socket.close();
			await Promise.all([...sockets].map(connection => {
				const closed = new Promise(resolve => connection.once('close', resolve));
				connection.terminate();
				return bounded(closed, 2_000, 'Notes socket cleanup');
			}));
		},
	};
}

/** Uses the framework's HTTP and realtime adapters against a normal edition URL. */
export function createNotesViewer(origin, cookie, collection, transport) {
	return createAgentConversation({
		view: 'conversation',
		http: createAgentConversationHttp({
			baseUrl: origin + collection, view: 'conversation', headers: () => ({ Cookie: cookie, Origin: origin }),
		}),
		realtime: { subscribe: (_id, handlers) => transport.attach(handlers) },
	});
}

/** Loads and validates a saved conversation through the public client without opening a socket. */
export async function readNotesConversationSnapshot(origin, cookie, path) {
	const separator = path.lastIndexOf('/');
	const viewer = createNotesViewer(origin, cookie, path.slice(0, separator), {
		/** Provides a subscription with no live delivery for a saved-history read. */
		attach() { return () => {}; },
	});
	try {
		await viewer.open(path.slice(separator + 1));
		const { snapshot } = viewer.getState();
		assert.ok(snapshot, 'The authorized conversation must have a saved snapshot.');
		return snapshot;
	} finally {
		viewer.dispose();
	}
}

/** Waits for viewer evidence without a recurring request or a state polling timer. */
export async function viewUntil(viewer, predicate, label) {
	const ready = Promise.withResolvers();
	const unsubscribe = viewer.onChange(state => { if (predicate(state)) ready.resolve(state); });
	try {
		return await bounded(ready.promise, 10_000, label);
	} finally {
		unsubscribe();
	}
}
