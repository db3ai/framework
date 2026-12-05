import { app } from '../server/appContext';
import { QueueableJob } from '../queue';
import type { ChannelMessage } from './contracts';

/** A send held back until its in-app item has stayed unread for a while. */
export type NotificationFollowUp = {
	/** The `notifications` row that records it. */
	notificationId: string;
	/** The message the channel's driver rendered, as JSON. */
	message: ChannelMessage;
};

/** Sends a held message only while its in-app item is unread, and only once. */
export class NotificationFollowUpJob extends QueueableJob<NotificationFollowUp> {
	static jobName = 'NotificationFollowUpJob';

	async handle(): Promise<void> {
		await app().notifications.sendHeld(this.data.notificationId, this.data.message);
	}
}
