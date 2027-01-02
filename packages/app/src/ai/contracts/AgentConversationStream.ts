import type { AgentConversationTimelineItem, AgentStreamEvent, AgentToolErrorPayload, QueuedAgentRunResponse } from './AgentProtocol';
import type { AgentConversationAttention, AgentConversationNotice } from './AgentConversationAttention';

/** Measured input for the last model call, distinct from cumulative billed usage. */
export interface AgentContextState {
	model: string;
	/** Authoritative model capacity supplied by the application; unknown capacity stays null. */
	windowTokens: number | null;
	inputTokens: number | null;
	status: 'measured' | 'compacting' | 'compacted';
	compactions: number;
}

/** Private provider checkpoint. Never include its opaque input in client projections. */
export interface AgentContextCheckpoint {
	model: string;
	/** Digest of the originating Responses account, absent on legacy checkpoints. */
	account?: string;
	/** Server-owned SDK items; deliberately opaque to browser type consumers. */
	input: unknown[];
	throughSequence: number;
	/** Already-admitted followups were not seen by the model and must survive the checkpoint. */
	excludedRequestIds: string[];
}

/** Authorized output projection. Knowing an ID never grants access. */
export type AgentView = 'admin' | 'conversation' | 'status';

/** Persisted lifecycle of the current turn, independent of viewer/socket lifetime. */
export interface AgentRunState {
	aiRequestId: string;
	status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'blocked' | 'cancelled';
	attempt: number;
	startedAt: string | null;
	completedAt: string | null;
	error: AgentToolErrorPayload | null;
}

/** Display-ready saved messages, tool outcomes and provider reasoning summaries. */
export type AgentTimelineEntry = AgentConversationTimelineItem;

/** Allowlisted activity, without arbitrary prompts or provider diagnostics. */
export interface AgentActivity { code: string; label: string; current?: number; total?: number }

/** Transient output and canonical saved-item corrections; none are journalled. */
export type AgentConversationEvent = AgentStreamEvent
	| { type: 'item.changed'; item: AgentTimelineEntry }
	| { type: 'history.changed' }
	| { type: 'context.changed'; context: AgentContextState }
	| { type: 'run.state'; run: AgentRunState; queued: number }
	| { type: 'status.changed'; activity: AgentActivity | null };

/** Best-effort live delivery. Refresh/history, rather than delta replay, repairs missed output. */
export interface AgentLiveUpdate {
	conversationId: string;
	view: AgentView;
	aiRequestId: string;
	attempt: number;
	itemId: string | null;
	event: AgentConversationEvent;
}

/** Recent authoritative history and execution state. Older pages use database message order. */
export interface AgentConversationSnapshot {
	context?: AgentContextState | null;
	/** Latest reason the conversation needs attention; unread state lives in the in-app inbox. */
	attention?: { id: string; kind: AgentConversationAttention['kind']; urgency: AgentConversationAttention['urgency']; note: string | null } | null;
	conversationId: string;
	view: AgentView;
	timeline: AgentTimelineEntry[];
	run: AgentRunState | null;
	activity: AgentActivity | null;
	older: number | null;
	queued: number;
}

/** Identity supplied by trusted HTTP/socket adapters, never from request JSON. */
export interface AgentReadContext { userId: string; scopeId?: string }

/** Current writer fence and FIFO pending request IDs on the existing conversation record. */
export interface AgentStreamState {
	context?: AgentContextState;
	/** Provider-only compacted input; the full transcript is retained separately. */
	contextCheckpoint?: AgentContextCheckpoint;
	/** Survives later admissions and stays independent of execution. */
	attention?: AgentConversationAttention;
	/** `notify_user` request of the current run, turned into attention when it ends. */
	notice?: AgentConversationNotice;
	owner: string | null;
	run: AgentRunState;
	activity: AgentActivity | null;
	pending?: string[];
	/** Messages sent while the run works, delivered before its next model call. */
	steering?: AgentSteeringMessage[];
	/** Idempotency keys of steering messages the current turn has already read. */
	steered?: string[];
	/** Request ID of a running turn asked to end now so its unread steering starts the next turn. */
	interrupt?: string;
	/**
	 * Request ID of an ended turn whose queue job was asked to stop the work it still does for
	 * that turn, such as checks in `onQueuedEvent` after `run.completed`.
	 */
	stopAfterTurn?: string;
}

/** One message waiting to join the active run. */
export interface AgentSteeringMessage { message: string; files?: string[]; idempotencyKey: string; createdAt: string }

/** Adds a message to the conversation's running turn. */
export interface AgentSteerInput { conversationId: string; message: string; files?: string[]; idempotencyKey: string }

/** Whether the running turn took the message; when not, send it as a normal followup. */
export interface AgentSteerResult { accepted: boolean; aiRequestId: string | null }

/** Ends the running turn now so the messages it has not read yet start the next turn. */
export interface AgentInterruptInput { conversationId: string }

/** Whether a running turn with unread steering was asked to end. */
export interface AgentInterruptResult { interrupted: boolean; aiRequestId: string | null }

/** One intentional send; its UUID survives an uncertain HTTP response. */
export interface AgentSendInput { conversationId: string | null; message: string; idempotencyKey: string }

/** Stops the conversation's current turn and queued inputs under its database lock. */
export interface AgentStopInput { conversationId: string }

/** Acknowledges the current turn, or null when this conversation has never run. */
export interface AgentStopResult extends AgentStopInput { aiRequestId: string | null; status: AgentRunState['status'] | null }

/** App-owned authenticated HTTP boundary. Inspectors omit send. */
export interface AgentHttpAdapter {
	/** Admits work, queuing behind an active turn without awaiting generation. */
	send?(input: AgentSendInput, signal: AbortSignal): Promise<QueuedAgentRunResponse>;
	/** Cancels execution independently of the viewing connection. */
	stop?(input: AgentStopInput, signal: AbortSignal): Promise<AgentStopResult>;
	/** Loads saved history and current execution state. */
	load(conversationId: string, signal: AbortSignal): Promise<AgentConversationSnapshot>;
	/** Loads an older page in database order. */
	history?(conversationId: string, before: number, signal: AbortSignal): Promise<AgentConversationSnapshot>;
}

/** Subscription callbacks implemented by the application's shared WebSocket owner. */
export interface AgentRealtimeHandlers {
	/** Runs after authorization on initial connection and every reconnect. */
	subscribed(): void;
	/** Supplies a frame for validation by the shared conversation client. */
	update(value: unknown): void;
	/** Reports transport health independently of execution. */
	connection(state: 'connecting' | 'connected' | 'disconnected'): void;
	/** Clears restricted state when access is revoked. */
	denied(): void;
}

/** Reuses the app's socket; cleanup removes only this conversation subscription. */
export interface AgentRealtimeAdapter {
	/** Connects the app-owned transport and returns subscription cleanup. */
	subscribe(conversationId: string, handlers: AgentRealtimeHandlers): () => void;
}

/** Immutable browser state; presentation never owns execution. */
export interface AgentClientState {
	snapshot: AgentConversationSnapshot | null;
	connection: 'idle' | 'connecting' | 'connected' | 'disconnected' | 'denied';
	synchronizing: boolean;
	sending: boolean;
	canSend: boolean;
	/** Retries the retained submission after an uncertain transport outcome. */
	canRetrySend: boolean;
	error: string | null;
}

/** Observational notices, unsuitable for business side effects. */
export type AgentStreamNotice = { type: 'snapshot'; snapshot: AgentConversationSnapshot }
	| ({ type: 'event' } & AgentLiveUpdate)
	| { type: 'connection'; connection: AgentClientState['connection'] }
	| { type: 'error'; message: string };
