/**
 * Latest durable reason a conversation needs someone's attention. Each recipient gets
 * an in-app item (and push or email, by their level) when the app configures
 * `ai.streaming.attention`; reading the chat marks that item read. Reading never
 * resolves an approval or input request.
 */
export interface AgentConversationAttention {
	/** Stable occurrence key; a retry of the same occurrence notifies nobody again. */
	id: string;
	kind: 'completed' | 'failed' | 'blocked' | 'approval' | 'input';
	createdAt: string;
	/** Users told about it: the person who asked for the run, unless a producer names others. */
	recipients: string[];
	/** `urgent` when the AI said so with `notify_user`; urgent skips most of the wait before push and email. */
	urgency: 'normal' | 'urgent';
	/** What the AI wants the reader to know, from `notify_user`; shown instead of the default text. */
	note?: string;
}

/** What the AI asked for with `notify_user` during the current run; applied when the run ends. */
export interface AgentConversationNotice {
	aiRequestId: string;
	urgency: 'normal' | 'urgent';
	note: string;
	/** True when the AI is waiting on the user; the attention kind becomes `input`. */
	needsInput: boolean;
}
