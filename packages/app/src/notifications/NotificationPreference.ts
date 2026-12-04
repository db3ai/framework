import { ActiveRecord, type FieldBuilder } from '../db';
import type { NotificationLevel } from './contracts';

/** How loudly one user wants to be told about things; install through app migrations. */
export class NotificationPreference extends ActiveRecord {
	static override table = 'notification_preferences';
	static override requestFillable: string[] = [];
	static override comment = 'Each user\'s choice of which notifications may reach them outside the app.';

	/** Defines the owner and their chosen level. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			userId: field.string({ column: 'user_id', required: true, length: 255, maxLength: 255, unique: true }),
			level: field.string({ required: true, length: 16, maxLength: 16, comment: 'everything, important or inApp.' }),
			updatedAt: field.timestamp({ column: 'updated_at', auto: 'update' }),
		};
	}

	declare id: string;
	declare userId: string;
	declare level: NotificationLevel;
	declare updatedAt: Date | null;
}
