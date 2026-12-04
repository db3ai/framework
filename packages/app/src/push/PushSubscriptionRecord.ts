import { ActiveRecord, type FieldBuilder } from '../db';

/** One browser or device that receives a user's web push notifications; install through app migrations. */
export class PushSubscriptionRecord extends ActiveRecord {
	static override table = 'push_subscriptions';
	static override requestFillable: string[] = [];
	static override comment = 'Browsers and devices that receive web push notifications for a user.';

	/** Defines the device owner, push endpoint and its encryption keys. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			userId: field.string({ column: 'user_id', required: true, length: 255, maxLength: 255, index: true }),
			endpoint: field.text({ required: true, hidden: true, comment: 'Push service URL chosen by the browser.' }),
			endpointHash: field.string({ column: 'endpoint_hash', required: true, length: 64, maxLength: 64, unique: true, hidden: true }),
			p256dh: field.string({ required: true, length: 128, maxLength: 128, hidden: true }),
			auth: field.string({ required: true, length: 64, maxLength: 64, hidden: true }),
			label: field.string({ length: 120, maxLength: 120, comment: 'Readable device name, such as "Chrome on macOS".' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
			lastUsedAt: field.timestamp({ column: 'last_used_at' }),
		};
	}

	declare id: string;
	declare userId: string;
	declare endpoint: string;
	declare endpointHash: string;
	declare p256dh: string;
	declare auth: string;
	declare label: string | null;
	declare createdAt: Date;
	declare lastUsedAt: Date | null;
}
