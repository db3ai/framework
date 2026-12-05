import { tool } from '@openai/agents';
import { z } from 'zod';
import { app } from '../server/appContext';
import type { AgentTool } from './contracts/Agent';

/** Instructions that explain `notify_user` to the model. */
export const NOTIFY_USER_INSTRUCTIONS = `# Telling the user when you finish

The person who asked may have left this chat. When this turn ends they get a quiet notification that you finished. Call notify_user once, just before you finish, only when they should hear something more specific: that you need their input or a decision, or that something needs their attention soon. Use urgency "urgent" only when waiting would cause real harm or cost, for example production is down or a deploy is stuck half way; most notices are "normal". Keep the note to one plain sentence.`;

/**
 * `notify_user`: lets the AI say how the end of this run should be announced. The
 * notice is applied when the run ends, so a run notifies once.
 */
export function notifyUserTool(run: () => { conversationId: string; aiRequestId: string } | null): AgentTool {
	return Object.assign(tool({
		name: 'notify_user',
		description: 'Sets the notification the user gets when this turn ends: a one-sentence note, whether you need their input, and normal or urgent. Call at most once, just before finishing.',
		parameters: z.object({
			note: z.string().min(1).max(300).describe('One plain sentence for the notification, such as "I need you to choose a payment provider."'),
			needs_input: z.boolean().describe('True when you are waiting on the user to answer or decide something.'),
			urgency: z.enum(['normal', 'urgent']).describe('"urgent" only when waiting would cause real harm or cost.'),
		}),
		execute: async ({ note, needs_input, urgency }) => {
			const current = run();
			if (!current) return { saved: false, reason: 'Notifications are not available for this conversation.' };
			await app().ai.conversations.requestNotice(current.conversationId, { aiRequestId: current.aiRequestId, note, needsInput: needs_input, urgency });
			return { saved: true };
		},
	}), { title: 'Notify the user', description: 'Choose how the user is told when this turn ends.' });
}
