import { app } from '../server/appContext';
import { QueueableJob } from '../queue';
import type { MailMessage } from '../mail';
import type { PushMessage, PushSendOptions } from '../push/contracts';

/** A push or email held back until its in-app item has stayed unread for a while. */
export type NotificationFollowUp = {
	userId: string;
	/** The in-app item that, once read, cancels this follow-up. */
	inAppId: string;
	push?: { message: PushMessage; options?: PushSendOptions };
	mail?: MailMessage;
};

/**
 * Sends a held push or email only if the user still has not read the in-app item. Each
 * channel is claimed on the item first, so a retried send or a repeated job sends once.
 */
export class NotificationFollowUpJob extends QueueableJob<NotificationFollowUp> {
	static jobName = 'NotificationFollowUpJob';

	/** Skips quietly when the item was read, archived, deleted or already sent on that channel. */
	async handle(): Promise<void> {
		const { inAppId, userId, push, mail } = this.data;
		if (push) await claimed(inAppId, 'push', () => app().push.send(userId, push.message, push.options));
		if (mail) await claimed(inAppId, 'mail', () => app().mail.send(mail));
	}
}

/** Sends once under the item's claim, giving the claim back when the send fails so the job's retry sends. */
async function claimed(inAppId: string, channel: 'push' | 'mail', send: () => Promise<unknown>): Promise<void> {
	if (!await app().inApp.claimFollowUp(inAppId, channel)) return;
	try { await send(); }
	catch (error) { await app().inApp.releaseFollowUp(inAppId, channel); throw error; }
}
