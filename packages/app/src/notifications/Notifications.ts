import type { UserIdentity, UserIdentityModel } from '../auth';
import type { InApp } from '../in-app';
import type { Mail } from '../mail';
import type { Push } from '../push';
import type { Queue } from '../queue';
import { NotificationFollowUpJob } from './NotificationFollowUpJob';
import { NotificationRecord } from './NotificationRecord';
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
	 * Delivers selected channels for one canonical user and records each in the
	 * `notifications` table. With an in-app item, every other channel waits in a follow-up
	 * job and goes out only while the item is unread; its row is the claim, so a retry
	 * whose earlier attempt failed part way sends only what is missing, never twice.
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
		const row = { userId, type: notification.type, key: key ?? null };
		const context: notifications.NotificationRenderContext = { inApp: null };

		if (channels.includes('inApp')) {
			if (!notification.toInApp) throw new Error(`Notification "${notification.type}" selected inApp without a toInApp() renderer.`);
			const scope = notification.scope?.(user) ?? { type: 'account' as const };
			const subject = notification.subject?.(user);
			const message = notification.toInApp(user);
			[result.inApp] = await this.services.inApp().send(userId, message, { scope, type: notification.type, ...key === undefined ? {} : { key }, ...subject ? { subject } : {} });
			const inAppId = result.inApp.id;
			context.inApp = { id: inAppId, subject: subject ?? null };
			if (!await NotificationRecord.where({ inAppId, channel: 'inApp' }).first()) {
				await NotificationRecord.create({ ...row, channel: 'inApp', address: userId, content: this.#keeps(notification.type) ? message : null, status: 'sent', reference: inAppId, inAppId, sentAt: new Date() }).save();
			}
		}
		for (const channel of channels) {
			if (channel === 'inApp') continue;
			const address = routes.get(channel);
			if (!address) continue;
			const driver = this.channel(channel);
			const message = driver.render(notification, user, context);
			const entry = { ...row, channel, address, content: this.#stored(notification.type, driver, message) };
			if (!context.inApp) {
				const record = await NotificationRecord.create({ ...entry, status: 'sending' }).save();
				sent.set(channel, await this.#send(record, message));
				continue;
			}
			const inAppId = context.inApp.id;
			const record = await NotificationRecord.where({ inAppId, channel }).first() ?? await NotificationRecord.create({ ...entry, inAppId, status: 'held' }).save();
			const seconds = Math.max(0, Math.trunc(notification.holdUntilUnread?.(channel, user) ?? 0));
			await this.services.queue().dispatch(new NotificationFollowUpJob({ notificationId: record.id, message }), seconds ? { delaySeconds: seconds } : {});
			sent.set(channel, 'held');
		}

		return { ...result, channels: Object.fromEntries(sent) };
	}

	/**
	 * Sends a held message if its in-app item is still unread and nobody sent it yet;
	 * otherwise records it as skipped or leaves it. For `NotificationFollowUpJob`.
	 */
	async sendHeld(notificationId: string, message: notifications.ChannelMessage): Promise<void> {
		const record = await NotificationRecord.find(notificationId);
		if (!record?.inAppId) return;
		const inAppId = record.inAppId;
		// One statement: claimed only while held and while the item is unread, so a read that lands first always wins.
		const claimed = await NotificationRecord.getDb()(NotificationRecord.table)
			.where({ id: notificationId, status: 'held' })
			.whereExists(query => query.select(1).from(InAppRecord.table).where('id', inAppId).whereNull('read_at').whereNull('archived_at'))
			.update({ status: 'sending', updated_at: new Date() });
		if (claimed === 1) { await this.#send(record, message); return; }
		if (!await this.services.inApp().isUnread(inAppId)) await NotificationRecord.where('id', notificationId).where('status', 'held').patch({ status: 'skipped' });
	}

	/**
	 * Sends a composed one-off message: routes it unless an address is set, records it,
	 * sends it and leaves the outcome on the record. For `NotificationRecord#send()`.
	 */
	async sendRecord(record: NotificationRecord, message: notifications.ChannelMessage): Promise<void> {
		if (!record.type?.trim()) throw new Error('Notification type is required.');
		const driver = this.channel(message.channel);
		if (!record.address) {
			const [user] = await this.#resolveUsers(record.userId);
			const address = await driver.route(user);
			if (!address) throw new Error(`Channel "${message.channel}" cannot reach user ${record.userId}.`);
			record.address = address;
		}
		record.channel = message.channel;
		record.content = this.#stored(record.type, driver, message);
		record.status = 'sending';
		await record.save();
		await this.#send(record, message);
	}

	/** Whether rows of this type keep their content. */
	#keeps(type: string): boolean {
		return !this.options.withoutContent?.includes(type);
	}

	/** What the row keeps of a message: what the driver's `store()` returns, by default the whole message. */
	#stored(type: string, driver: notifications.NotificationChannelDriver<TUser>, message: notifications.ChannelMessage): unknown {
		if (!this.#keeps(type)) return null;
		return (driver.store ? driver.store(message) : message) ?? null;
	}

	/** Sends through the channel and records the outcome; a failed held send goes back to held so the job's retry sends. */
	async #send(record: NotificationRecord, message: notifications.ChannelMessage): Promise<unknown> {
		try {
			const sent = await this.channel(record.channel).send(record.address, message);
			const id = (sent as { id?: unknown } | null)?.id;
			const outcome = { status: 'sent' as const, sentAt: new Date(), reference: typeof id === 'string' ? id.slice(0, 255) : null, error: null };
			await NotificationRecord.where('id', record.id).patch(outcome);
			Object.assign(record, outcome);
			return sent;
		} catch (error) {
			const outcome = { status: record.inAppId ? 'held' as const : 'failed' as const, error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) };
			await NotificationRecord.where('id', record.id).patch(outcome);
			Object.assign(record, outcome);
			throw error;
		}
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
