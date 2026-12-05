import type { UserIdentity, UserIdentityModel } from '../auth';
import type { InApp } from '../in-app';
import type { Mail } from '../mail';
import type { Push } from '../push';
import type { Queue } from '../queue';
import { NotificationFollowUpJob } from './NotificationFollowUpJob';
import { NotificationDeliveryRecord } from './NotificationDeliveryRecord';
import { InAppRecord } from '../in-app/InAppRecord';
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
	 * Delivers selected channels for one canonical user and logs each send outside the
	 * inbox. With an in-app item, every other channel waits in a follow-up job and goes
	 * out only while the item is unread; its log row is the claim, so a retry whose
	 * earlier attempt failed part way sends only what is missing, never twice.
	 */
	async #deliver(user: TUser, notification: notifications.Notification<TUser>): Promise<notifications.NotificationDelivery> {
		const userId = String(user.id);
		const result: notifications.NotificationDelivery = { userId, inApp: null, channels: {} };
		const sent = new Map<string, unknown>();
		let channels = [...new Set(notification.via(user))];
		const configured = new Map(Object.entries(this.options.types ?? {})).get(notification.type) ?? this.options.channels;
		// Channels the app turned off need no driver; the rest must be registered.
		if (configured) channels = channels.filter(channel => configured.includes(channel));
		for (const channel of channels) if (channel !== 'inApp') this.channel(channel);
		const routes = new Map<string, string>();
		for (const channel of channels) {
			if (channel === 'inApp') continue;
			const address = await this.channel(channel).route(user);
			if (address) routes.set(channel, address);
		}
		channels = channels.filter(channel => channel === 'inApp' || routes.has(channel));
		if (channels.some(channel => channel !== 'inApp')) {
			const level = await this.level(userId);
			if (level === 'inApp' || level === 'important' && !notification.important?.(user)) channels = channels.filter(channel => channel === 'inApp');
		}
		if (!channels.length) return result;
		const key = notification.key?.(user);

		if (channels.includes('inApp')) {
			if (!notification.toInApp) throw new Error(`Notification "${notification.type}" selected inApp without a toInApp() renderer.`);
			const scope = notification.scope?.(user) ?? { type: 'account' as const };
			const subject = notification.subject?.(user);
			[result.inApp] = await this.services.inApp().send(userId, notification.toInApp(user), { scope, type: notification.type, ...key === undefined ? {} : { key }, ...subject ? { subject } : {} });
		}
		const keepsContent = this.options.log?.content?.includes(notification.type) ?? false;
		for (const channel of channels) {
			if (channel === 'inApp') continue;
			const address = routes.get(channel);
			if (!address) continue;
			const message = this.channel(channel).render(notification, user);
			const entry = { userId, type: notification.type, key: key ?? null, channel, address, content: keepsContent ? message : null };
			if (!result.inApp) {
				const record = await NotificationDeliveryRecord.create({ ...entry, status: 'sending' }).save();
				sent.set(channel, await this.#send(record, message));
				continue;
			}
			const inAppId = result.inApp.id;
			const record = await NotificationDeliveryRecord.where({ inAppId, channel }).first() ?? await NotificationDeliveryRecord.create({ ...entry, inAppId, status: 'held' }).save();
			const seconds = Math.max(0, Math.trunc(notification.holdUntilUnread?.(channel, user) ?? 0));
			await this.services.queue().dispatch(new NotificationFollowUpJob({ deliveryId: record.id, message }), seconds ? { delaySeconds: seconds } : {});
			sent.set(channel, 'held');
		}

		return { ...result, channels: Object.fromEntries(sent) };
	}

	/**
	 * Sends a held message if its in-app item is still unread and nobody sent it yet;
	 * otherwise records it as skipped or leaves it. For `NotificationFollowUpJob`.
	 */
	async sendHeld(deliveryId: string, message: unknown): Promise<void> {
		const record = await NotificationDeliveryRecord.find(deliveryId);
		if (!record?.inAppId) return;
		const inAppId = record.inAppId;
		// One statement: claimed only while held and while the item is unread, so a read that lands first always wins.
		const claimed = await NotificationDeliveryRecord.getDb()(NotificationDeliveryRecord.table)
			.where({ id: deliveryId, status: 'held' })
			.whereExists(query => query.select(1).from(InAppRecord.table).where('id', inAppId).whereNull('read_at').whereNull('archived_at'))
			.update({ status: 'sending', updated_at: new Date() });
		if (claimed === 1) { await this.#send(record, message); return; }
		if (!await this.services.inApp().isUnread(inAppId)) await NotificationDeliveryRecord.where('id', deliveryId).where('status', 'held').patch({ status: 'skipped' });
	}

	/** Sends through the channel and records the outcome; a failed held send goes back to held so the job's retry sends. */
	async #send(record: NotificationDeliveryRecord, message: unknown): Promise<unknown> {
		try {
			const sent = await this.channel(record.channel).send(record.address, message);
			const id = (sent as { id?: unknown } | null)?.id;
			await NotificationDeliveryRecord.where('id', record.id).patch({ status: 'sent', sentAt: new Date(), reference: typeof id === 'string' ? id.slice(0, 255) : null, error: null });
			return sent;
		} catch (error) {
			await NotificationDeliveryRecord.where('id', record.id).patch({ status: record.inAppId ? 'held' : 'failed', error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
			throw error;
		}
	}

	/** What was sent where, newest first: for a user, a notification type and/or its key. At most 100. */
	async deliveries(filter: { userId?: string; type?: string; key?: string }): Promise<notifications.NotificationDeliveryEntry[]> {
		let query = NotificationDeliveryRecord.query();
		if (filter.userId) query = query.where('userId', filter.userId);
		if (filter.type) query = query.where('type', filter.type);
		if (filter.key) query = query.where('key', filter.key);
		const rows = await query.orderBy('id', 'desc').limit(100).all();
		return rows.map(row => ({ id: row.id, userId: row.userId, type: row.type, key: row.key, channel: row.channel, address: row.address, content: row.content ?? null, status: row.status, reference: row.reference, error: row.error, inAppId: row.inAppId, sentAt: row.sentAt, createdAt: row.createdAt }));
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
