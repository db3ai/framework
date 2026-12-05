import { ulid } from '@db3.ai/pure/ulid';
import type { UserIdentity, UserIdentityModel } from '../auth';
import type { InApp } from '../in-app';
import type { Mail } from '../mail';
import type { Push } from '../push';
import type { Queue } from '../queue';
import { NotificationFollowUpJob } from './NotificationFollowUpJob';
import { NotificationDeliveryRecord } from './NotificationDeliveryRecord';
import { mailChannel, pushChannel } from './channels';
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
	readonly #drivers = new Map<string, notifications.NotificationChannelDriver<TUser>>();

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
		this.#drivers.set('mail', mailChannel(services.mail) as unknown as notifications.NotificationChannelDriver<TUser>);
		this.#drivers.set('push', pushChannel(services.push) as unknown as notifications.NotificationChannelDriver<TUser>);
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
	 * Delivers selected channels for one canonical user. With an in-app item, every other
	 * channel goes through a follow-up job that claims that channel for the item, so a
	 * retry whose earlier attempt failed part way still sends what is missing, never twice,
	 * and nothing once the item is read.
	 */
	async #deliver(user: TUser, notification: notifications.Notification<TUser>): Promise<notifications.NotificationDelivery> {
		const userId = String(user.id);
		const result: notifications.NotificationDelivery = { userId, inApp: null, channels: {} };
		let channels = [...new Set(notification.via(user))];
		for (const channel of channels) if (channel !== 'inApp') this.channel(channel);
		const configured = this.options.types?.[notification.type] ?? this.options.channels;
		if (configured) channels = channels.filter(channel => configured.includes(channel));
		const reachable = await Promise.all(channels.map(channel => channel === 'inApp' || this.channel(channel).reachable(user)));
		channels = channels.filter((_channel, index) => reachable[index]);
		if (channels.some(channel => channel !== 'inApp')) {
			const level = await this.level(userId);
			if (level === 'inApp' || level === 'important' && !notification.important?.(user)) channels = channels.filter(channel => channel === 'inApp');
		}
		if (!channels.length) return result;

		if (channels.includes('inApp')) {
			if (!notification.toInApp) throw new Error(`Notification "${notification.type}" selected inApp without a toInApp() renderer.`);
			const scope = notification.scope?.(user) ?? { type: 'account' as const };
			const key = notification.key?.(user);
			const subject = notification.subject?.(user);
			[result.inApp] = await this.services.inApp().send(userId, notification.toInApp(user), { scope, type: notification.type, ...key === undefined ? {} : { key }, ...subject ? { subject } : {} });
		}
		for (const channel of channels) {
			if (channel === 'inApp') continue;
			const driver = this.channel(channel);
			const message = driver.render(notification, user);
			if (!result.inApp) { result.channels[channel] = await driver.send(userId, message); continue; }
			const seconds = Math.max(0, Math.trunc(notification.holdUntilUnread?.(channel, user) ?? 0));
			await this.services.queue().dispatch(new NotificationFollowUpJob({ userId, inAppId: result.inApp.id, channel, message }), seconds ? { delaySeconds: seconds } : {});
			result.channels[channel] = 'held';
		}

		return result;
	}

	/** Adds a channel, such as Slack or SMS; notifications then pick it by name in `via()`. */
	extend(name: string, driver: notifications.NotificationChannelDriver<TUser>): void {
		if (name === 'inApp') throw new Error('The in-app inbox is not a channel driver.');
		this.#drivers.set(name, driver);
	}

	/** The driver for a channel other than `inApp`. */
	channel(name: notifications.NotificationChannel): notifications.NotificationChannelDriver<TUser> {
		const driver = this.#drivers.get(name);
		if (!driver) throw new Error(`Notification channel "${name}" is not registered.`);
		return driver;
	}

	/**
	 * Claims one channel's send about an in-app item while the item is unread. A retry
	 * or duplicate job finds it claimed and sends nothing.
	 *
	 * @returns Whether this caller won the claim and should send.
	 */
	async claim(inAppId: string, channel: notifications.NotificationChannel): Promise<boolean> {
		if (!await this.services.inApp().isUnread(inAppId)) return false;
		await NotificationDeliveryRecord.getDb()(NotificationDeliveryRecord.table).insert({ id: ulid(), in_app_id: inAppId, channel, sent_at: null, created_at: new Date() }).onConflict(['in_app_id', 'channel']).ignore();
		return await NotificationDeliveryRecord.where({ inAppId, channel }).whereNull('sentAt').patch({ sentAt: new Date() }) === 1;
	}

	/** Gives back a claim whose send failed, so the next attempt sends. */
	async release(inAppId: string, channel: notifications.NotificationChannel): Promise<void> {
		await NotificationDeliveryRecord.where({ inAppId, channel }).patch({ sentAt: null });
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
