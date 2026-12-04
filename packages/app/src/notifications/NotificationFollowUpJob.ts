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

/** Sends a held push or email only if the user still has not read the in-app item. */
export class NotificationFollowUpJob extends QueueableJob<NotificationFollowUp> {
	static jobName = 'NotificationFollowUpJob';

	/** Skips quietly when the item was read, archived or deleted. */
	async handle(): Promise<void> {
		if (!await app().inApp.isUnread(this.data.inAppId)) return;
		if (this.data.push) await app().push.send(this.data.userId, this.data.push.message, this.data.push.options);
		if (this.data.mail) await app().mail.send(this.data.mail);
	}
}
