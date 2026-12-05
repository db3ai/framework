import { app } from '../server/appContext';
import { QueueableJob } from '../queue';
import type { NotificationChannel } from './contracts';

/** One channel's message held back until its in-app item has stayed unread for a while. */
export type NotificationFollowUp = {
	userId: string;
	/** The in-app item that, once read, cancels this follow-up. */
	inAppId: string;
	channel: NotificationChannel;
	/** The message the channel's driver rendered. */
	message: unknown;
};

/** Sends a held message only while its in-app item is unread, and only once per channel. */
export class NotificationFollowUpJob extends QueueableJob<NotificationFollowUp> {
	static jobName = 'NotificationFollowUpJob';

	async handle(): Promise<void> {
		const { inAppId, userId, channel, message } = this.data;
		const notifications = app().notifications;
		if (!await notifications.claim(inAppId, channel)) return;
		try { await notifications.channel(channel).send(userId, message); }
		catch (error) { await notifications.release(inAppId, channel); throw error; }
	}
}
