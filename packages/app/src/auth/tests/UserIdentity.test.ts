import { describe, expect, it } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { AuthProvider, AuthToken, UserIdentity } from '../index';

const providerAvatar = 'https://example.com/google-avatar.png';
const accountAvatar = 'https://example.com/custom-avatar.png';

describe('UserIdentity avatar', () => {
	it('persists and serializes the account avatar URL', async () => {
		const user = new UserIdentity({
			name: 'Steve OBrien',
			email: 'steve@example.com',
			avatarUrl: 'https://example.com/avatar.png',
		});

		await expect(user.getDataForDb({
			isInsert: true,
		})).resolves.toMatchObject({
			avatar_url: 'https://example.com/avatar.png',
		});
		expect(user.toJSON()).toMatchObject({
			avatarUrl: 'https://example.com/avatar.png',
		});
	});

	it('backfills a missing account avatar from a verified provider', async () => {
		await expect(signInWithProviderAvatar(null)).resolves.toBe(providerAvatar);
	});

	it('preserves an account avatar when a provider reports another image', async () => {
		await expect(signInWithProviderAvatar(accountAvatar)).resolves.toBe(accountAvatar);
	});
});

describe('UserIdentity preferences', () => {
	it('stores interface choices as JSON and reads them back', async () => {
		const user = new UserIdentity({ name: 'Steve', email: 'steve@example.com', preferences: { sidebar: 'icons', sidebarWidth: 180 } });

		const row = await user.getDataForDb({ isInsert: true });
		expect(JSON.parse(String(row.preferences))).toEqual({ sidebar: 'icons', sidebarWidth: 180 });
		expect(user.toJSON()).toMatchObject({ preferences: { sidebar: 'icons', sidebarWidth: 180 } });
	});
});

/**
 * Signs in an existing linked account through the real Auth store and reads its persisted avatar.
 *
 * @param avatarUrl - Existing account avatar value.
 * @returns Avatar after the provider sign-in transaction commits.
 */
async function signInWithProviderAvatar(avatarUrl: string | null): Promise<string | null | undefined> {
	const database = await createGeneratedTestDatabase('auth_avatar');
	const email = 'avatar@example.test';
	let application: App | undefined;
	try {
		application = new App({ db: database.db, auth: { providers: { password: true, google: {
			provider: 'google',
			/** Supplies verified display claims at the simulated external boundary. */
			async verify() { return { provider: 'google', providerUserId: 'google-user-1', email, avatarUrl: providerAvatar }; },
		} } } });
		await application.db.install(UserIdentity, AuthProvider, AuthToken);
		const { user } = await application.auth.registerWithPassword({ name: 'Avatar fixture', email, password: 'Existing avatar password 12' });
		user.avatarUrl = avatarUrl;
		await user.save();
		await application.auth.linkProvider(user, 'google', {});
		const signedIn = await application.auth.authenticateProvider('google', {});
		expect(signedIn?.id).toBe(user.id);
		const saved = await UserIdentity.findByPk(user.id!, application.db.knex);
		expect(saved?.avatarUrl).toBe(signedIn?.avatarUrl);
		return saved?.avatarUrl;
	} finally {
		try { await application?.close(); } finally { await database.destroy(); }
	}
}
