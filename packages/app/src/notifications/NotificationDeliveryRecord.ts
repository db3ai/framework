import { ActiveRecord, type FieldBuilder } from '../db';
import type { NotificationDeliveryStatus } from './contracts';

/**
 * The delivery log: one row per send outside the in-app inbox, with where it went and what
 * happened. Held sends are claimed here once per in-app item and channel, so retries never
 * send twice. Install through app migrations; prune with `pruneNotificationDeliveries`.
 */
export class NotificationDeliveryRecord extends ActiveRecord {
	static override table = 'notification_deliveries';
	static override requestFillable: string[] = [];
	static override comment = 'Sends outside the in-app inbox: where each went and what happened.';

	/** Defines who, what, where, the content when kept, and the outcome. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			userId: field.string({ column: 'user_id', required: true, length: 255, maxLength: 255, indexes: [{ name: 'notification_deliveries_user_type', columns: ['user_id', 'type'] }] }),
			type: field.string({ required: true, length: 120, maxLength: 120 }),
			key: field.string({ column: 'notification_key', length: 255, maxLength: 255, comment: 'The notification key, when it has one.' }),
			channel: field.string({ required: true, length: 40, maxLength: 40, comment: 'mail, push or an app channel such as slack.' }),
			address: field.string({ required: true, length: 320, maxLength: 320, comment: 'Where it went: email address, Slack user, phone number or user id for push.' }),
			content: field.json<unknown>({ comment: 'The rendered message, kept only for types the app lists in notifications.log.content.' }),
			status: field.string({ required: true, length: 16, maxLength: 16, comment: 'held, sending, sent, failed or skipped (read first).' }),
			reference: field.string({ length: 255, maxLength: 255, comment: 'The provider message id, when returned.' }),
			error: field.string({ length: 1000, maxLength: 1000 }),
			inAppId: field.string({ column: 'in_app_id', length: 26, maxLength: 26, indexes: [{ name: 'notification_deliveries_item_channel', columns: ['in_app_id', 'channel'], unique: true }], comment: 'The in-app item a held send waits on.' }),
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
	declare status: NotificationDeliveryStatus;
	declare reference: string | null;
	declare error: string | null;
	declare inAppId: string | null;
	declare sentAt: Date | null;
	declare createdAt: Date;
	declare updatedAt: Date | null;
}
