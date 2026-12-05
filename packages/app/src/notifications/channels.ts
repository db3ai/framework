import { createHash } from 'node:crypto';
import type { UserIdentity } from '../auth';
import type { Mail, MailMessage } from '../mail';
import type { Push } from '../push';
import type { PushMessage, PushSendOptions } from '../push/contracts';
import type { NotificationChannelDriver } from './contracts';

/** Email through `app().mail`; routes to the user's email address and renders `toMail()`. */
export function mailChannel(mail: () => Mail): NotificationChannelDriver<UserIdentity, MailMessage> {
	return {
		route: user => user.email || null,
		render(notification, user) {
			if (!notification.toMail) throw new Error(`Notification "${notification.type}" selected mail without a toMail() renderer.`);
			return withDeliveryKey(notification.toMail(user), notification.type, notification.key?.(user), String(user.id));
		},
		send: (_address, message) => mail().send(message),
	};
}

/** Web push through `app().push`; routes to users with a saved device and renders `toPush()`. */
export function pushChannel(push: () => Push): NotificationChannelDriver<UserIdentity, { message: PushMessage; options: PushSendOptions }> {
	return {
		route: async user => await push().hasDevices(String(user.id)) ? String(user.id) : null,
		render(notification, user) {
			if (!notification.toPush) throw new Error(`Notification "${notification.type}" selected push without a toPush() renderer.`);
			const { ttlSeconds, urgency, ...message } = notification.toPush(user);
			return { message, options: { ...ttlSeconds === undefined ? {} : { ttlSeconds }, ...urgency ? { urgency } : {} } };
		},
		send: async (userId, { message, options }) => ({ devices: await push().send(userId, message, options) }),
	};
}

/**
 * Adds a stable provider retry identity when the renderer did not provide one.
 *
 * @param message - Provider-neutral mail content rendered by the notification.
 * @param type - Stable notification type.
 * @param key - Optional application-owned occurrence key.
 * @param userId - Canonical recipient identity.
 * @returns Original or copied message with an idempotency key when possible.
 */
function withDeliveryKey(message: MailMessage, type: string, key: string | undefined, userId: string): MailMessage {
	if (message.idempotencyKey || !key) return message;
	const hash = createHash('sha256').update(JSON.stringify([type, key, userId])).digest('hex');
	return { ...message, idempotencyKey: `notification/${hash}` };
}
