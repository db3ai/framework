import type { AgentConversationAttention } from './contracts/AgentConversationAttention';
import type { AgentStreamState } from './contracts/AgentConversationStream';

/** Who asked for a run, saved on its root request by `Agent.requesterId()`. */
export function runRequester(metadata: Record<string, unknown> | null | undefined): string | null {
	const value = metadata?.requestedBy;
	return typeof value === 'string' && value ? value : null;
}

/**
 * Sets the attention for a run that just ended and drops its `notify_user` notice.
 * A completed run whose AI said it is waiting on the user becomes `input`.
 * Returns false when this occurrence is already the current one (a retry).
 */
export function endRunAttention(state: AgentStreamState, aiRequestId: string, status: 'completed' | 'failed' | 'blocked', requester: string | null): boolean {
	const notice = state.notice?.aiRequestId === aiRequestId ? state.notice : undefined;
	delete state.notice;
	const kind = notice?.needsInput && status === 'completed' ? 'input' : status;
	const id = `${aiRequestId}:${kind}`;
	if (state.attention?.id === id) return false;
	const attention: AgentConversationAttention = { id, kind, createdAt: new Date().toISOString(), recipients: requester ? [requester] : [], urgency: notice?.urgency ?? 'normal' };
	if (notice?.note) attention.note = notice.note;
	state.attention = attention;
	return true;
}
