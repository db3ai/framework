import { createHash } from 'node:crypto';
import type { UserIdentity, UserIdentityModel } from '../auth';
import type { InApp } from '../in-app';
import type { Mail, MailMessage } from '../mail';
import type { Push } from '../push';
import type { Queue } from '../queue';
import { NotificationFollowUpJob, type NotificationFollowUp } from './NotificationFollowUpJob';
import { NotificationPreferences } from './NotificationPreferences';
import type * as notifications from './contracts';

/** Framework channels and stores used by notifications, resolved on first use. */
export interface NotificationServices {
	inApp: () => InApp;
	mail: () => Mail;
	push: () => Push;
	queue: () => Queue;
	preferences?: () => Pick<NotificationPreferences, 'level' | 'setLevel'>;
}

/** Coordinates application-owned notification classes with framework channels. */
export class Notifications<TUser extends UserIdentity = UserIdentity> {
	readonly #preferences: () => Pick<NotificationPreferences, 'level' | 'setLevel'>;

	/**
	 * Creates the notification coordinator used by app().notifications.
	 *
	 * @param services - In-app inbox, mail, push, queue and preference stores.
	 * @param identityModel - Application identity model used to resolve ID recipients.
	 * @param options - Channels the app delivers on, overall and per notification type.
	 */
	constructor(
		private readonly services: NotificationServices,
		private readonly identityModel: UserIdentityModel<TUser>,
		private readonly options: notifications.NotificationOptions = {},
	) {
		const preferences = new NotificationPreferences();
		this.#preferences = services.preferences ?? (() => preferences);
	}

	/** The user's chosen level: `everything` (default), `important` or `inApp`. */
	level(userId: string): Promise<notifications.NotificationLevel> { return this.#preferences().level(userId); }

	/** Saves the user's chosen level. */
	setLevel(userId: string, level: notifications.NotificationLevel): Promise<notifications.NotificationLevel> { return this.#preferences().setLevel(userId, level); }

	/**
	 * Delivers one notification to one or more users through its `via()` channels,
	 * narrowed to the app's configured channels, the ones that reach each user, and
	 * each user's level.
	 *
	 * @param recipients - User model, ID, or an array mixing both forms.
	 * @param notification - Application-owned routing and channel renderers.
	 * @returns One delivery result per distinct resolved user.
	 */
	async send(
		recipients: notifications.NotificationRecipient<TUser> | readonly notifications.NotificationRecipient<TUser>[],
		notification: notifications.Notification<TUser>,
	): Promise<notifications.NotificationDelivery[]> {
		if (!notification.type?.trim()) throw new Error('Notification type is required.');
		const users = await this.#resolveUsers(recipients);
		const deliveries: notifications.NotificationDelivery[] = [];

		for (const user of users) deliveries.push(await this.#deliver(user, notification));

		return deliveries;
	}

	/**
	 * Delivers selected channels for one canonical user. With an in-app item, push and
	 * email go through a follow-up job that claims each channel on the item, so a retry
	 * whose earlier attempt failed part way still sends what is missing, and never twice.
	 */
	async #deliver(user: TUser, notification: notifications.Notification<TUser>): Promise<notifications.NotificationDelivery> {
		const userId = String(user.id);
		const result: notifications.NotificationDelivery = { userId, inApp: null, mail: null, push: null };
		let channels = [...new Set(notification.via(user))];
		if (channels.some(channel => !['inApp', 'mail', 'push'].includes(channel))) throw new Error(`Notification "${notification.type}" selected an unsupported channel.`);
		const configured = this.options.types?.[notification.type] ?? this.options.channels;
		if (configured) channels = channels.filter(channel => configured.includes(channel));
		channels = await this.#reachable(user, channels);
		if (channels.some(channel => channel !== 'inApp')) {
			const level = await this.level(userId);
			if (level === 'inApp' || level === 'important' && !notification.important?.(user)) channels = channels.filter(channel => channel === 'inApp');
		}
		if (!channels.length) return result;
		const scope = notification.scope?.(user) ?? { type: 'account' as const };
		const key = notification.key?.(user);

		if (channels.includes('inApp')) {
			if (!notification.toInApp) throw new Error(`Notification "${notification.type}" selected inApp without a toInApp() renderer.`);
			const subject = notification.subject?.(user);
			[result.inApp] = await this.services.inApp().send(userId, notification.toInApp(user), { scope, type: notification.type, ...key === undefined ? {} : { key }, ...subject ? { subject } : {} });
		}
		const held: Record<'push' | 'mail', NotificationFollowUp> = { push: { userId, inAppId: result.inApp?.id ?? '' }, mail: { userId, inAppId: result.inApp?.id ?? '' } };
		for (const channel of ['push', 'mail'] as const) {
			if (!channels.includes(channel)) continue;
			const hold = result.inApp ? Math.max(0, Math.trunc(notification.holdUntilUnread?.(channel, user) ?? 0)) : 0;
			if (channel === 'push') {
				if (!notification.toPush) throw new Error(`Notification "${notification.type}" selected push without a toPush() renderer.`);
				const { ttlSeconds, urgency, ...message } = notification.toPush(user);
				const options = { ...ttlSeconds === undefined ? {} : { ttlSeconds }, ...urgency ? { urgency } : {} };
				if (result.inApp) { held.push.push = { message, options }; await this.#hold(held.push, hold); result.push = 'held'; }
				else result.push = await this.services.push().send(userId, message, options);
			} else {
				if (!notification.toMail) throw new Error(`Notification "${notification.type}" selected mail without a toMail() renderer.`);
				const mail = withDeliveryKey(notification.toMail(user), notification.type, key, userId);
				if (result.inApp) { held.mail.mail = mail; await this.#hold(held.mail, hold); result.mail = 'held'; }
				else result.mail = await this.services.mail().send(mail);
			}
		}

		return result;
	}

	/** Keeps channels that can reach the user: mail needs an email address, push a saved device. */
	async #reachable(user: TUser, channels: notifications.NotificationChannel[]): Promise<notifications.NotificationChannel[]> {
		const email = (user as { email?: string | null }).email;
		const devices = channels.includes('push') && await this.services.push().hasDevices(String(user.id));
		return channels.filter(channel => channel === 'mail' ? Boolean(email) : channel === 'push' ? devices : true);
	}

	/** Queues a follow-up that sends only if the in-app item is still unread after `seconds`. */
	async #hold(followUp: NotificationFollowUp, seconds: number): Promise<void> {
		await this.services.queue().dispatch(new NotificationFollowUpJob(followUp), seconds ? { delaySeconds: seconds } : {});
	}

	/**
	 * Resolves model and ID inputs, rejecting missing identities before delivery.
	 *
	 * @param recipients - User model, ID, or bounded array of either form.
	 * @returns Distinct canonical users in first-seen order.
	 */
	async #resolveUsers(recipients: notifications.NotificationRecipient<TUser> | readonly notifications.NotificationRecipient<TUser>[]): Promise<TUser[]> {
		const input = Array.isArray(recipients) ? recipients : [recipients];
		if (input.length > 100) throw new Error('Notifications accepts at most 100 recipients per send.');
		const users = new Map<string, TUser>();

		for (const recipient of input) {
			const user = typeof recipient === 'string' ? await this.identityModel.find(recipient) : recipient;
			if (!user?.id) throw new Error('Notification recipient is unavailable.');
			users.set(String(user.id), user);
		}

		return [...users.values()];
	}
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
