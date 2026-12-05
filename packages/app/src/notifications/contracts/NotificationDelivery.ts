import type { InAppAcceptance } from '../../in-app';
import type { NotificationChannel } from './Notification';

/** Accepted channel outcomes for one resolved user. */
export interface NotificationDelivery {
	/** Stable recipient identity. */
	userId: string;
	/** Durable in-app acceptance, or null when the notification omitted the channel. */
	inApp: InAppAcceptance | null;
	/**
	 * Each other channel used: the driver's send result, or `held` when it waits for the
	 * in-app item (then it goes out only while that item is unread). Channels not used are absent.
	 */
	channels: Partial<Record<NotificationChannel, unknown>>;
}

/** Where a send outside the in-app inbox stands. `skipped` means the in-app item was read first. */
export type NotificationDeliveryStatus = 'held' | 'sending' | 'sent' | 'failed' | 'skipped';

/** One logged send: what went where, and what happened. */
export interface NotificationDeliveryEntry {
	id: string;
	userId: string;
	/** Notification type, such as `report.ready`. */
	type: string;
	/** The notification's `key()`, when it has one. */
	key: string | null;
	channel: NotificationChannel;
	/** Where it went: the email address, Slack user, phone number or user (push). */
	address: string;
	/** The rendered message, kept only for types listed in `notifications.log.content`. */
	content: unknown;
	status: NotificationDeliveryStatus;
	/** The provider's message id, when it returned one. */
	reference: string | null;
	error: string | null;
	/** The in-app item it waited on, if any. */
	inAppId: string | null;
	sentAt: Date | null;
	createdAt: Date;
}
