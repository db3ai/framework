import { createHash } from 'node:crypto';
import type { UserIdentity } from '../auth';
import type { Mail } from '../mail';
import type { Push } from '../push';
import type { NotificationChannelDriver } from './contracts';
import { MailMessage, PushMessage } from './messages';

/** Email through `app().mail`; routes to the user's email address and renders `toMail()`. */
export function mailChannel(mail: () => Mail): NotificationChannelDriver<UserIdentity, MailMessage> {
	return {
		route: user => user.email || null,
		render(notification, user) {
			if (!notification.toMail) throw new Error(`Notification "${notification.type}" selected mail without a toMail() renderer.`);
			return withDeliveryKey(notification.toMail(user), notification.type, notification.key?.(user), String(user.id));
		},
		send: (_address, { channel: _channel, ...message }) => mail().send(message),
	};
}

/**
 * Web push through `app().push`; routes to users with a saved device and renders
 * `toPush()`. Sent with an in-app item, the tag defaults to its subject, else its id.
 */
export function pushChannel(push: () => Push): NotificationChannelDriver<UserIdentity, PushMessage> {
	return {
		route: async user => await push().hasDevices(String(user.id)) ? String(user.id) : null,
		render(notification, user, { inApp }) {
			if (!notification.toPush) throw new Error(`Notification "${notification.type}" selected push without a toPush() renderer.`);
			const message = notification.toPush(user);
			const tag = message.tag ?? inApp?.subject ?? inApp?.id;
			return tag ? new PushMessage({ ...message, tag }) : message;
		},
		send: async (userId, { channel: _channel, ttlSeconds, urgency, ...message }) => ({
			devices: await push().send(userId, message, { ...ttlSeconds === undefined ? {} : { ttlSeconds }, ...urgency ? { urgency } : {} }),
		}),
	};
}

/**
 * Adds a stable provider retry identity when the renderer did not provide one.
 *
 * @param message - Mail rendered by the notification.
 * @param type - Stable notification type.
 * @param key - Optional application-owned occurrence key.
 * @param userId - Canonical recipient identity.
 * @returns Original or copied message with an idempotency key when possible.
 */
function withDeliveryKey(message: MailMessage, type: string, key: string | undefined, userId: string): MailMessage {
	if (message.idempotencyKey || !key) return message;
	const hash = createHash('sha256').update(JSON.stringify([type, key, userId])).digest('hex');
	return new MailMessage({ ...message, idempotencyKey: `notification/${hash}` });
}
