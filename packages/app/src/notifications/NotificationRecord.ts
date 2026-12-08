import { ActiveRecord, type FieldBuilder } from '../db';
import { app } from '../server/appContext';
import type { ChannelMessage, NotificationStatus } from './contracts';

const messages = new WeakMap<NotificationRecord, ChannelMessage>();

/** A one-off send: who, under what type, and the channel message. */
export interface ComposedNotification {
	/** The user, or their id. */
	user: string | { id: string | number };
	/** Notification type, such as `account.security`; it groups the history and the `withoutContent` setting. */
	type: string;
	/** Optional occurrence key, such as an order id. */
	key?: string;
	/** What to send, such as `new MailMessage({ to, subject, text })`; its `channel` picks the driver. */
	message: ChannelMessage;
}

/**
 * The notification history: one row per channel a notification went out on, the in-app
 * inbox included, with the address, the content the channel's driver keeps, and what
 * happened. Read it like any model (`NotificationRecord.where({ userId, type }).all()`);
 * send one message with `NotificationRecord.compose({ user, type, message }).send()`.
 * Install through app migrations; prune with `pruneNotifications`.
 */
export class NotificationRecord extends ActiveRecord {
	static override table = 'notifications';
	static override requestFillable: string[] = [];
	static override comment = 'Every notification sent, one row per channel: where it went, what it said and what happened.';

	/** Defines who, what, where, the stored content, and the outcome. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			userId: field.string({ column: 'user_id', required: true, length: 255, maxLength: 255, indexes: [{ name: 'notifications_user_type', columns: ['user_id', 'type'] }] }),
			type: field.string({ required: true, length: 120, maxLength: 120 }),
			key: field.string({ column: 'notification_key', length: 255, maxLength: 255, comment: 'The notification key, when it has one.' }),
			channel: field.string({ required: true, length: 40, maxLength: 40, comment: 'inApp, mail, push or an app channel such as slack.' }),
			address: field.string({ required: true, length: 320, maxLength: 320, comment: 'Where it went: email address, Slack user, phone number, or user id for inApp and push.' }),
			content: field.json<unknown>({ comment: 'The message as its channel driver stores it; null when the driver or the type keeps none.' }),
			status: field.string({ required: true, length: 16, maxLength: 16, comment: 'held, sending, sent, failed or skipped (read first).' }),
			reference: field.string({ length: 255, maxLength: 255, comment: 'The provider message id, when returned.' }),
			error: field.string({ length: 1000, maxLength: 1000 }),
			inAppId: field.string({ column: 'in_app_id', length: 26, maxLength: 26, indexes: [{ name: 'notifications_item_channel', columns: ['in_app_id', 'channel'], unique: true }], comment: 'The in-app item, or the one a held send waits on.' }),
			sentAt: field.timestamp({ column: 'sent_at' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
			updatedAt: field.timestamp({ column: 'updated_at', auto: 'update' }),
		};
	}

	declare id: string;
	declare userId: string;
	declare type: string;
	declare key: string | null;
	declare channel: string;
	declare address: string;
	declare content: unknown;
	declare status: NotificationStatus;
	declare reference: string | null;
	declare error: string | null;
	declare inAppId: string | null;
	declare sentAt: Date | null;
	declare createdAt: Date;
	declare updatedAt: Date | null;

	/**
	 * A one-off message to one user on one channel, ready to `send()`. It skips `via()`
	 * and the user's level: use it for key information the user must get.
	 */
	static compose(input: ComposedNotification): NotificationRecord {
		const record = NotificationRecord.create({ userId: String(typeof input.user === 'string' ? input.user : input.user.id), type: input.type, key: input.key ?? null, channel: input.message.channel });
		messages.set(record, input.message);
		return record;
	}

	/** Routes, records and sends a composed message; the row shows the outcome, and a failed send throws. */
	async send(): Promise<this> {
		const message = messages.get(this);
		if (!message) throw new Error('Only a composed notification can be sent: NotificationRecord.compose({ user, type, message }).send().');
		messages.delete(this);
		await app().notifications.sendRecord(this, message);
		return this;
	}
}
