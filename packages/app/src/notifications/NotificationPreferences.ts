import { NotificationPreference } from './NotificationPreference';
import type { NotificationLevel } from './contracts';

/** The levels a user can choose, loudest first. */
export const NOTIFICATION_LEVELS: readonly NotificationLevel[] = ['everything', 'important', 'inApp'];

/** Reads and saves each user's notification level; `everything` until they choose. */
export class NotificationPreferences {
	/** The user's level. */
	async level(userId: string): Promise<NotificationLevel> {
		const row = await NotificationPreference.where('userId', userId).first();
		return row && NOTIFICATION_LEVELS.includes(row.level) ? row.level : 'everything';
	}

	/** Saves the user's level. */
	async setLevel(userId: string, level: NotificationLevel): Promise<NotificationLevel> {
		if (!NOTIFICATION_LEVELS.includes(level)) throw new Error('Unknown notification level.');
		const changed = await NotificationPreference.where('userId', userId).patch({ level, updatedAt: new Date() });
		if (!changed) {
			try { await NotificationPreference.create({ userId, level }).save(); }
			// A concurrent first save won; keep the latest choice.
			catch (error) { if (!await NotificationPreference.where('userId', userId).patch({ level, updatedAt: new Date() })) throw error; }
		}
		return level;
	}
}
