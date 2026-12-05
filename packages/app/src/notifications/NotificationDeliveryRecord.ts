import { ActiveRecord, type FieldBuilder } from '../db';

/** One channel's send about one in-app item, claimed once so retries never send twice; install through app migrations. */
export class NotificationDeliveryRecord extends ActiveRecord {
	static override table = 'notification_deliveries';
	static override requestFillable: string[] = [];
	static override comment = 'Sends about in-app items on other channels, claimed once per channel.';

	/** Defines the item, the channel and when it went out. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			inAppId: field.string({ column: 'in_app_id', required: true, length: 26, maxLength: 26, indexes: [{ name: 'notification_deliveries_item_channel', columns: ['in_app_id', 'channel'], unique: true }] }),
			channel: field.string({ required: true, length: 40, maxLength: 40, comment: 'mail, push or an app channel such as slack.' }),
			sentAt: field.timestamp({ column: 'sent_at', comment: 'When the send was claimed; cleared again if it failed.' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		};
	}

	declare id: string;
	declare inAppId: string;
	declare channel: string;
	declare sentAt: Date | null;
	declare createdAt: Date;
}
