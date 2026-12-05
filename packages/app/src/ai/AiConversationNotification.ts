import type { UserIdentity } from '../auth';
import { app } from '../server/appContext';
import type { InAppMessage } from '../in-app/contracts';
import type { MailMessage } from '../mail';
import type { Notification, NotificationChannel } from '../notifications/contracts';
import type { PushMessage, PushSendOptions } from '../push/contracts';
import type { AiConversation } from './AiConversation';
import type { AgentAttentionOptions, AgentAttentionTarget } from './contracts/AgentAttentionOptions';
import type { AgentConversationAttention } from './contracts/AgentConversationAttention';

/** The in-app subject of a conversation; opening the chat reads items with it. */
export function aiConversationSubject(conversationId: string): string { return `ai.conversation:${conversationId}`; }

/** Default lines for each kind of attention. */
const DEFAULT_TEXT: Record<AgentConversationAttention['kind'], string> = {
	completed: 'Finished. Open the chat to review what it did.',
	input: 'Needs your input to carry on.',
	approval: 'Waiting for your approval.',
	failed: 'Stopped with an error.',
	blocked: 'Is blocked and needs you.',
};

/**
 * Tells the people a conversation needs: an in-app item about the chat, then push and
 * email if it is still unread a little later. Urgent attention, needed input,
 * approvals and failures count as important for users who chose that level.
 */
export class AiConversationNotification implements Notification<UserIdentity> {
	readonly type = 'ai.conversation';

	/** Captures the conversation's current attention and the app's presentation. */
	constructor(readonly conversation: AiConversation, readonly attention: AgentConversationAttention, readonly target: AgentAttentionTarget, readonly options: Pick<AgentAttentionOptions, 'channels' | 'pushHoldSeconds' | 'mailHoldSeconds'> = {}) {}

	/** In-app always; then the app's channels (default push, and email when the user has an address). */
	via(user: UserIdentity): readonly NotificationChannel[] {
		const channels = this.options.channels ?? ['push', 'mail'];
		return ['inApp', ...channels.filter(channel => channel !== 'mail' || user.email)];
	}

	/** The app's inbox scope for this conversation. */
	scope() { return this.target.scope; }

	/** One notification per occurrence; a retried run end notifies nobody again. */
	key(): string { return this.attention.id; }

	/** The chat, so opening it marks this item read. */
	subject(): string { return aiConversationSubject(String(this.conversation.id)); }

	/** Anything but a plain finish, or anything the AI marked urgent. */
	important(): boolean { return this.attention.urgency === 'urgent' || this.attention.kind !== 'completed'; }

	/** Push waits briefly and email longer, so someone already in the chat is not pinged. */
	holdUntilUnread(channel: 'push' | 'mail'): number {
		const hold = channel === 'push' ? { normal: 15, urgent: 5, ...this.options.pushHoldSeconds } : { normal: 600, urgent: 60, ...this.options.mailHoldSeconds };
		return this.attention.urgency === 'urgent' ? hold.urgent : hold.normal;
	}

	/** The feed item. */
	toInApp(): InAppMessage {
		const context = this.target.context;
		return {
			title: this.#title(),
			body: this.#body(),
			severity: this.attention.kind === 'failed' ? 'error' : this.attention.urgency === 'urgent' || this.attention.kind !== 'completed' ? 'warning' : 'success',
			presentation: 'inbox',
			action: { label: 'Open chat', href: this.target.href },
			...context && Object.keys(context).length ? { context } : {},
		};
	}

	/** The phone or desktop notification. */
	toPush(): PushMessage & PushSendOptions {
		return { title: this.#title(), body: this.#body(), href: this.target.href, tag: this.subject(), urgency: this.attention.urgency === 'urgent' ? 'high' : 'normal' };
	}

	/** The email, sent only if the chat stays unread. */
	toMail(user: UserIdentity): MailMessage {
		if (!user.email) throw new Error('The user has no email address.');
		const href = app().url.to(this.target.href);
		return { to: user.email, subject: this.#title(), text: `${this.#body()}\n\nOpen the chat: ${href}` };
	}

	/** "AI: <chat title>", with the chat's emoji when it has one. */
	#title(): string {
		const name = this.target.name ?? 'AI';
		const title = this.conversation.title?.trim() || 'Chat';
		return `${this.conversation.icon ? `${this.conversation.icon} ` : ''}${name}: ${title}`.slice(0, 255);
	}

	/** The AI's own note, or a line for the kind of attention. */
	#body(): string { return (this.attention.note?.trim() || DEFAULT_TEXT[this.attention.kind]).slice(0, 1000); }
}
