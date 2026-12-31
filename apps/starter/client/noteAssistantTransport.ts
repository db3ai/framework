import { createAgentConversationHttp, type AgentHttpAdapter, type AgentRealtimeAdapter, type AgentRealtimeHandlers } from '@db3.ai/app/ai/client';
import { WebSocketClient, type WebSocketClientState } from '@db3.ai/app/websocket/client';

/** A non-successful Notes response with the status needed for session and submission handling. */
export class NotesRequestError extends Error {
	/** Associates the public response with its HTTP status. */
	constructor(readonly status: number, message: string) { super(message); }
}

/** Reads a same-origin Notes response and retains server status for in-flight cancellation. */
export async function notesJson(path: string, options?: RequestInit): Promise<unknown> {
	const response = await fetch(path, { ...options, cache: 'no-store' });
	if (response.status === 204) return null;
	const value: unknown = await response.json().catch(cause => {
		if (response.ok) throw cause;
		return null;
	});
	if (response.ok) return value;
	const message = typeof value === 'object' && value && 'message' in value && typeof value.message === 'string'
		? value.message : 'Notes could not complete the request.';
	throw new NotesRequestError(response.status, message);
}

/** Adapts Notes admission and stop receipts to the common viewer contract. */
export function noteAssistantHttp(baseUrl: string): AgentHttpAdapter {
	const reads = createAgentConversationHttp({ baseUrl, view: 'conversation' });
	return {
		...reads,
		/** Uses the viewer's retained submission key through transport retries. */
		async send(input, signal) {
			const value = await notesJson(baseUrl + '/queue', {
				method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
				body: JSON.stringify({ conversationId: input.conversationId, message: input.message }),
			});
			if (!value || typeof value !== 'object' || !('requestId' in value) || !('conversationId' in value) || !('jobId' in value) ||
				typeof value.requestId !== 'string' || typeof value.conversationId !== 'string' ||
				(typeof value.jobId !== 'string' && typeof value.jobId !== 'number')) {
				throw new Error('Notes returned an invalid submission receipt.');
			}
			return { conversationId: value.conversationId, jobId: value.jobId, aiRequestId: value.requestId, traceId: value.requestId };
		},
		/** Lets the viewer refresh the committed status after the stop acknowledgement. */
		async stop(input, signal) {
			await notesJson(`${baseUrl}/${encodeURIComponent(input.conversationId)}/stop`, { method: 'POST', signal });
			return { conversationId: input.conversationId, aiRequestId: null, status: null };
		},
	};
}

/** Shares one cookie-authenticated Notes socket across conversation selections. */
export function noteAssistantSocket(): AgentRealtimeAdapter & { close(): void } {
	const handlers = new Map<string, AgentRealtimeHandlers>();
	const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
	const socket = new WebSocketClient({
		url: `${protocol}//${location.host}/ws/notes`, auth: 'cookie',
		/** Reloads the saved conversation after every successful subscription. */
		onSubscribed(channel) { handlers.get(channel)?.subscribed(); },
		/** Clears private state when the host denies this conversation. */
		onChannelDenied(channel) { handlers.get(channel)?.denied(); },
		/** Lets each viewer distinguish the transport from its durable run. */
		onState(state) { for (const listener of handlers.values()) changeConnection(listener, state); },
	});
	return {
		/** Attaches one conversation and removes only its own channel membership when released. */
		subscribe(id, callbacks) {
			const channel = `ai:conversation:${id}:conversation`;
			handlers.set(channel, callbacks);
			const detach = socket.channel(channel).on('updates', callbacks.update);
			socket.connect();
			changeConnection(callbacks, socket.state);
			return () => {
				if (handlers.get(channel) === callbacks) handlers.delete(channel);
				detach();
			};
		},
		/** Cancels reconnect and closes the page's own socket. */
		close() { handlers.clear(); socket.close(); },
	};
}

/** Reports accepted connections and invalid credentials through the common viewer interface. */
function changeConnection(callbacks: AgentRealtimeHandlers, state: WebSocketClientState): void {
	if (state === 'denied') callbacks.denied();
	else if (state === 'connected' || state === 'connecting') callbacks.connection(state);
	else callbacks.connection('disconnected');
}
