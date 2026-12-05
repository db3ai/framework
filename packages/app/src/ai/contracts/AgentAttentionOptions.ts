import type { InAppScope } from '../../in-app/contracts';
import type { AiConversation } from '../AiConversation';

/** Where a conversation lives in the app, for its notifications. */
export interface AgentAttentionTarget {
	/** Inbox scope the items belong to, such as `{ type: 'organization', id }`. */
	scope: InAppScope;
	/** Root-relative page that opens this conversation. */
	href: string;
	/** Short labels that place the item in the app, such as `{ app: 'shop' }`, for per-area unread counts. */
	context?: Record<string, string>;
	/** Display name of the assistant in titles, default "AI". */
	name?: string;
}

/**
 * Turns conversation attention into notifications through `app().notifications`:
 * an in-app item for each recipient (the app's unread feed), and push or email
 * following the app's notification channels (type `ai.conversation`) and each
 * user's level. Without this, attention is only saved.
 */
export interface AgentAttentionOptions {
	/** Where the conversation lives; null skips notifying about it. */
	target(conversation: AiConversation): AgentAttentionTarget | null | Promise<AgentAttentionTarget | null>;
	/** Channels besides the in-app item, default `['push', 'mail']`; `[]` keeps chat notices in-app only. */
	channels?: readonly ('push' | 'mail')[];
	/** Seconds push waits for the user to open the chat first: default 15, urgent 5. */
	pushHoldSeconds?: { normal?: number; urgent?: number };
	/** Seconds email waits for the user to open the chat first: default 600, urgent 60. */
	mailHoldSeconds?: { normal?: number; urgent?: number };
}
