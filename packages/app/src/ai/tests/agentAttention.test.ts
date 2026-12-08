import { describe, expect, it } from 'vitest';
import { endRunAttention, runRequester } from '../agentAttention';
import { AiConversationNotification } from '../AiConversationNotification';
import type { AiConversation } from '../AiConversation';
import type { AgentStreamState } from '../contracts/AgentConversationStream';

/** A conversation state whose run just ended. */
function state(notice?: AgentStreamState['notice']): AgentStreamState {
	return { owner: null, run: { aiRequestId: 'run-1', status: 'completed', attempt: 1, startedAt: null, completedAt: null, error: null }, activity: null, ...notice ? { notice } : {} };
}

describe('run attention', () => {
	it('tells the person who asked, and turns the AI notice into input with its urgency and note', () => {
		const plain = state();
		expect(endRunAttention(plain, 'run-1', 'completed', runRequester({ requestedBy: 'ann' }))).toBe(true);
		expect(plain.attention).toMatchObject({ id: 'run-1:completed', kind: 'completed', recipients: ['ann'], urgency: 'normal' });
		expect(endRunAttention(plain, 'run-1', 'completed', 'ann')).toBe(false);

		const asked = state({ aiRequestId: 'run-1', note: 'Pick a plan.', needsInput: true, urgency: 'urgent' });
		endRunAttention(asked, 'run-1', 'completed', 'ann');
		expect(asked.attention).toMatchObject({ id: 'run-1:input', kind: 'input', urgency: 'urgent', note: 'Pick a plan.' });
		expect(asked.notice).toBeUndefined();

		const failed = state({ aiRequestId: 'run-1', note: 'Needs a key.', needsInput: true, urgency: 'normal' });
		endRunAttention(failed, 'run-1', 'failed', null);
		expect(failed.attention).toMatchObject({ kind: 'failed', recipients: [], note: 'Needs a key.' });

		const stale = state({ aiRequestId: 'older-run', note: 'Old.', needsInput: true, urgency: 'urgent' });
		endRunAttention(stale, 'run-1', 'completed', 'ann');
		expect(stale.attention).toMatchObject({ kind: 'completed', urgency: 'normal' });
		expect(stale.attention?.note).toBeUndefined();
		expect(runRequester(null)).toBeNull();
	});

	it('offers push and email; the app\'s notification config decides which go out', () => {
		const attention = { id: 'run-1:completed', kind: 'completed' as const, recipients: ['ann'], urgency: 'normal' as const };
		const notification = new AiConversationNotification({ id: 'c1' } as AiConversation, attention, { scope: { type: 'team', id: 'team' }, href: '/chats/c1' });
		expect(notification.type).toBe('ai.conversation');
		expect(notification.via()).toEqual(['inApp', 'push', 'mail']);
	});

});
