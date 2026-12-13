import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthPasskey, AuthProvider, AuthToken, AuthTwoFactor, PasskeyError, PasswordLoginAttempt, PasswordResetToken, TwoFactorRequiredError, UserIdentity, passkeyProviderName, totpCode, totpStep } from '@db3.ai/app/auth';
import { TestPasskey } from '@db3.ai/app/auth/test/passkey';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const origin = 'https://passkeys.example.test';
/** A fresh password each run; these accounts only exist in a throwaway database. */
const password = randomBytes(12).toString('hex');
let database: GeneratedTestDatabase;
let application: App;
let accountNumber = 0;

/** A new password account. */
async function account() {
	const email = `passkey-${++accountNumber}@example.test`;
	return { email, ...(await application.auth.registerWithPassword({ name: 'Passkey person', email, password })) };
}

/** Adds a software passkey to an account and returns it. */
async function addPasskey(user: UserIdentity, options: ConstructorParameters<typeof TestPasskey>[1] = {}) {
	const device = new TestPasskey(origin, options);
	const prompt = await application.auth.passkeys.registrationOptions(user);
	const added = await application.auth.passkeys.register(user, { state: prompt.state, response: device.create(prompt.options) });
	return { device, added };
}

/** Signs in with a passkey, from a fresh prompt. */
async function signIn(device: TestPasskey) {
	const prompt = await application.auth.passkeys.signInOptions();
	return application.auth.issueTokenForPasskey({ state: prompt.state, response: device.get(prompt.options) });
}

describe('passkeys', () => {
	beforeAll(async () => {
		database = await createGeneratedTestDatabase('auth_passkeys');
		application = new App({ db: database.db, config: { security: { key: Security.generateKey() }, auth: { passkeys: { name: 'db3 test', origin } } } });
		await application.db.install(UserIdentity, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor, AuthPasskey);
	});

	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); }
	});

	it('adds a passkey that then signs in on its own, without an email or password', async () => {
		const { user } = await account();
		const { device, added } = await addPasskey(user);
		expect(added).toMatchObject({ name: 'iCloud Keychain', synced: true, lastUsedAt: null });
		const session = await signIn(device);
		expect(session.user.id).toBe(user.id);
		expect(await application.auth.authenticateToken(session.token)).not.toBeNull();
		const [listed] = await application.auth.passkeys.list(user);
		expect(listed.lastUsedAt).not.toBeNull();
		const stored = await application.db.knex('auth_passkeys').where('user_id', user.id).first();
		expect(stored.public_key).toBeTruthy();
	});

	it('counts as both factors when two-factor sign-in is on', async () => {
		const { email, user } = await account();
		const { secret } = await application.auth.startTwoFactor(user, { issuer: 'db3 test' });
		await application.auth.confirmTwoFactor(user, totpCode(secret, totpStep()));
		await expect(application.auth.issueTokenForPassword({ email, password })).rejects.toBeInstanceOf(TwoFactorRequiredError);
		const { device } = await addPasskey(user);
		expect((await signIn(device)).user.id).toBe(user.id);
	});

	it('refuses a prompt answered twice, an old prompt and an unknown passkey', async () => {
		const { user } = await account();
		const { device } = await addPasskey(user);
		const first = await application.auth.passkeys.signInOptions();
		const second = await application.auth.passkeys.signInOptions();
		const answer = device.get(second.options);
		await application.auth.issueTokenForPasskey({ state: second.state, response: answer });
		await expect(application.auth.issueTokenForPasskey({ state: second.state, response: answer })).rejects.toBeInstanceOf(PasskeyError);
		// Issued before the prompt that already signed in, so it can't be used any more.
		await expect(application.auth.issueTokenForPasskey({ state: first.state, response: device.get(first.options) })).rejects.toThrow(/already used/);
		const stranger = new TestPasskey(origin);
		await expect(signIn(stranger)).rejects.toThrow(/not added/);
	});

	it('refuses a passkey made for another site, or a prompt state from another step', async () => {
		const { user } = await account();
		const phishing = new TestPasskey('https://passkeys.example.test.evil.example');
		const prompt = await application.auth.passkeys.registrationOptions(user);
		await expect(application.auth.passkeys.register(user, { state: prompt.state, response: phishing.create(prompt.options) })).rejects.toBeInstanceOf(PasskeyError);
		const signInPrompt = await application.auth.passkeys.signInOptions();
		await expect(application.auth.passkeys.register(user, { state: signInPrompt.state, response: new TestPasskey(origin).create(prompt.options) })).rejects.toThrow(/expired/);
		const other = await account();
		await expect(application.auth.passkeys.register(other.user, { state: prompt.state, response: new TestPasskey(origin).create(prompt.options) })).rejects.toThrow(/another account/);
		expect(await application.auth.passkeys.list(user)).toEqual([]);
	});

	it('keeps a security key\'s use counter and refuses a cloned key that goes backwards', async () => {
		const { user } = await account();
		const { device, added } = await addPasskey(user, { synced: false, aaguid: '00000000-0000-0000-0000-000000000000' });
		expect(added).toMatchObject({ name: 'Passkey', synced: false });
		await signIn(device);
		await signIn(device);
		expect((await application.db.knex('auth_passkeys').where('id', added.id).first()).counter).toBe(2);
		await application.db.knex('auth_passkeys').where('id', added.id).update({ counter: 10 });
		await expect(signIn(device)).rejects.toBeInstanceOf(PasskeyError);
	});

	it('renames and removes only the account\'s own passkeys', async () => {
		const owner = await account();
		const other = await account();
		const { device, added } = await addPasskey(owner.user, { aaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4' });
		expect(added.name).toBe('Google Password Manager');
		expect(await application.auth.passkeys.rename(other.user, added.id, 'Mine now')).toBe(false);
		expect(await application.auth.passkeys.rename(owner.user, added.id, '  Work phone  ')).toBe(true);
		expect((await application.auth.passkeys.list(owner.user))[0].name).toBe('Work phone');
		expect(await application.auth.passkeys.remove(other.user, added.id)).toBe(false);
		expect(await application.auth.passkeys.remove(owner.user, added.id)).toBe(true);
		await expect(signIn(device)).rejects.toThrow(/not added/);
	});

	it('never lets an old prompt add back a passkey that was removed', async () => {
		const { user } = await account();
		const device = new TestPasskey(origin);
		const prompt = await application.auth.passkeys.registrationOptions(user);
		const answer = device.create(prompt.options);
		const added = await application.auth.passkeys.register(user, { state: prompt.state, response: answer });
		await application.auth.passkeys.remove(user, added.id);
		await expect(application.auth.passkeys.register(user, { state: prompt.state, response: answer })).rejects.toThrow(/was removed/);
		expect(await application.auth.passkeys.list(user)).toEqual([]);
		expect(await application.auth.passkeys.remove(user, added.id)).toBe(false);
		// The same password manager can make a new one.
		expect((await application.auth.passkeys.registrationOptions(user)).options.excludeCredentials).toEqual([]);
	});

	it('refuses a racing sign-in that would move a security key\'s counter back', async () => {
		const { user } = await account();
		const { device, added } = await addPasskey(user, { synced: false });
		const older = await application.auth.passkeys.signInOptions();
		const newer = await application.auth.passkeys.signInOptions();
		const lowAnswer = device.get(older.options);
		const highAnswer = device.get(newer.options);
		await application.auth.issueTokenForPasskey({ state: newer.state, response: highAnswer });
		// The older prompt is refused by time; with the counter checked too, neither order can lower it.
		await expect(application.auth.issueTokenForPasskey({ state: older.state, response: lowAnswer })).rejects.toBeInstanceOf(PasskeyError);
		expect((await application.db.knex('auth_passkeys').where('id', added.id).first()).counter).toBe(2);
	});

	it('moves passkeys to the account that remains when two accounts merge', async () => {
		const from = await account();
		const into = await account();
		const { device } = await addPasskey(from.user);
		await application.auth.mergeUsers(from.user.id!, into.user);
		expect((await signIn(device)).user.id).toBe(into.user.id);
	});

	it('names well-known password managers', () => {
		expect(passkeyProviderName('FBFC3007-154E-4ECC-8C0B-6E020557D7BD')).toBe('iCloud Keychain');
		expect(passkeyProviderName('00000000-0000-0000-0000-000000000000')).toBeNull();
	});
});
