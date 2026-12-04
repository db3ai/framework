import type { InAppAcceptance } from '../../in-app';
import type { MailDelivery } from '../../mail';
/** Accepted channel outcomes for one resolved user. */
export interface NotificationDelivery {
	/** Stable recipient identity. */
	userId: string;
	/** Durable in-app acceptance, or null when the notification omitted the channel. */
	inApp: InAppAcceptance | null;
	/** Mail transport acceptance, `held` when it waits for the in-app item to stay unread, or null when not sent. */
	mail: MailDelivery | 'held' | null;
	/** Devices that accepted the push, `held` when it waits for the in-app item to stay unread, or null when not sent. */
	push: number | 'held' | null;
}
