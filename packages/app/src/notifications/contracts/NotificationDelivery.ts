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

/** Where one row of the history stands. `skipped` means the in-app item was read first. */
export type NotificationStatus = 'held' | 'sending' | 'sent' | 'failed' | 'skipped';
