import { app } from '../server/appContext';
import { QueueableJob } from '../queue';

/** A logged send held back until its in-app item has stayed unread for a while. */
export type NotificationFollowUp = {
	/** The `notification_deliveries` row that records it. */
	deliveryId: string;
	/** The message the channel's driver rendered. */
	message: unknown;
};

/** Sends a held message only while its in-app item is unread, and only once. */
export class NotificationFollowUpJob extends QueueableJob<NotificationFollowUp> {
	static jobName = 'NotificationFollowUpJob';

	async handle(): Promise<void> {
		await app().notifications.sendHeld(this.data.deliveryId, this.data.message);
	}
}
