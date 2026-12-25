import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor, UserIdentity } from '@db3.ai/app/auth';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { App } from '@db3.ai/app/server';

const password = 'original-test-password-123';
const replacement = 'replacement-test-password-456';
let database: GeneratedTestDatabase;
let application: App;
let accountNumber = 0;

/** Creates an independent account and its first real bearer session. */
async function account() {
	return application.auth.registerWithPassword({ name: 'Session test', email: `sessions-${++accountNumber}@example.test`, password });
}

/** Verifies a token through a fresh request, as another device would use it. */
async function authenticate(token: string) {
	return application.requestContext.run(() => application.auth.authenticateToken(token));
}

describe('account-wide session revocation', () => {
	beforeAll(async () => {
		database = await createGeneratedTestDatabase('auth_revocation');
		application = new App({ db: database.db });
		await application.db.install(UserIdentity, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor);
	});

	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); }
	});

	it('shares bearer verification only within its active request and refreshes after revocation', async () => {
		const contract = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/auth-request-scope-v1.json', import.meta.url), 'utf8'));
		expect(contract.version).toBe(1);
		const [owner, peer] = await Promise.all([
			application.auth.registerWithPassword({ name: 'Request owner', email: contract.owner, password }),
			application.auth.registerWithPassword({ name: 'Request peer', email: contract.peer, password }),
		]);
		/** Confirms that a bearer chooses its own request actor and session together. */
		async function check(expected: typeof owner, ipAddress: string) {
			expect((await application.auth.authenticateToken(expected.token, { ipAddress }))?.id).toBe(expected.user.id);
			expect(String(application.auth.token?.id)).toBe(expected.sessionId);
		}
		/** Reads the device address saved by the real bearer verification. */
		async function ownerAddress() {
			const sessions = await application.auth.tokensFor(owner.user);
			return sessions.find(session => String(session.id) === owner.sessionId)?.ipAddress;
		}
		await application.requestContext.run(async () => {
			await Promise.all([check(owner, contract.initialAddress), check(owner, contract.repeatAddress)]);
			await check(peer, contract.initialAddress);
			await check(owner, contract.repeatAddress);
			expect(await ownerAddress()).toBe(contract.initialAddress);

			await application.requestContext.run(() => check(owner, contract.nextRequestAddress));
			await check(owner, contract.repeatAddress);
			expect(await ownerAddress()).toBe(contract.nextRequestAddress);

			expect(await application.auth.revokeCurrentToken()).toBe(true);
			expect(await application.auth.authenticateToken(owner.token)).toBeNull();
			await check(peer, contract.initialAddress);
			expect(await application.auth.revokeAllTokens(peer.user)).toBe(1);
			expect(await application.auth.authenticateToken(peer.token)).toBeNull();
		});
		expect(await authenticate(owner.token)).toBeNull();
		expect(await authenticate(peer.token)).toBeNull();
	});

	it('persists the shared absolute, relative and absent session deadlines', async () => {
		const contract = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/session-expiry-v1.json', import.meta.url), 'utf8'));
		expect(contract.version).toBe(1);
		const { user } = await account();
		const absoluteAt = new Date(contract.absoluteAt);
		const fixed = await application.auth.createToken(user, { expiresAt: absoluteAt, expiresInMs: contract.relativeMs });
		const start = Date.now();
		const relative = await application.auth.createToken(user, { expiresInMs: contract.relativeMs });
		const finish = Date.now();
		const timeless = await application.auth.createToken(user, { expiresAt: null, expiresInMs: contract.relativeMs });
		const expired = await application.auth.createToken(user, { expiresAt: new Date(contract.expiredAt) });
		expect(fixed.expiresAt?.toISOString()).toBe(absoluteAt.toISOString());
		expect(relative.expiresAt!.getTime()).toBeGreaterThanOrEqual(start + contract.relativeMs);
		expect(relative.expiresAt!.getTime()).toBeLessThanOrEqual(finish + contract.relativeMs);
		expect(timeless.expiresAt).toBeNull();
		for (const issued of [fixed, relative, timeless]) expect((await authenticate(issued.token))?.id).toBe(user.id);
		expect(await authenticate(expired.token)).toBeNull();
		const sessions = (await application.auth.tokensFor(user)).map(token => token.toSessionData());
		expect(sessions).toContainEqual(expect.objectContaining({ id: fixed.sessionId, expiresAt: absoluteAt.toISOString() }));
		expect(sessions).toContainEqual(expect.objectContaining({ id: timeless.sessionId, expiresAt: null }));
		expect(sessions.some(session => session.id === expired.sessionId)).toBe(false);
		expect(await application.auth.revokeToken(user, timeless.sessionId)).toBe(true);
		expect(await authenticate(timeless.token)).toBeNull();
	});

	it('says when an account signs in from a browser and device it has never used', async () => {
		const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
		const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
		const first = await application.auth.registerWithPassword({ name: 'Devices', email: `devices-${++accountNumber}@example.test`, password }, { userAgent: mac });
		expect(first.newDevice).toBe(false);
		expect((await application.auth.createToken(first.user, { userAgent: mac })).newDevice).toBe(false);
		const phone = await application.auth.createToken(first.user, { userAgent: iphone, location: 'Cheltenham, England, GB' });
		expect(phone.newDevice).toBe(true);
		const listed = (await application.auth.tokensFor(first.user)).find(token => token.id === phone.sessionId)?.toSessionData();
		expect(listed).toMatchObject({ label: 'Safari (iOS)', location: 'Cheltenham, England, GB' });
		// Signing out does not make the device new again.
		await application.auth.revokeAllTokens(first.user);
		expect((await application.auth.createToken(first.user, { userAgent: iphone })).newDevice).toBe(false);
	});

	it('revokes all devices and cached authentication while preserving other accounts and future sign-ins', async () => {
		const owner = await account();
		const second = await application.auth.createToken(owner.user);
		const other = await account();
		await application.requestContext.run(async () => {
			await application.auth.authenticateToken(second.token);
			await application.auth.authenticateToken(owner.token);
			expect(await application.auth.revokeAllTokens(owner.user)).toBe(2);
			expect(application.auth.user).toBeNull();
			expect(application.auth.token).toBeNull();
			expect(await application.auth.authenticateToken(owner.token)).toBeNull();
			expect(await application.auth.authenticateToken(second.token)).toBeNull();
		});
		expect(await authenticate(owner.token)).toBeNull();
		expect(await authenticate(second.token)).toBeNull();
		expect((await authenticate(other.token))?.id).toBe(other.user.id);
		expect(await application.auth.tokensFor(owner.user)).toEqual([]);
		expect(await application.auth.revokeAllTokens(owner.user)).toBe(0);
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password })).not.toBeNull();
	});

	it('resets a password, revokes every device and invalidates all older recovery links', async () => {
		const owner = await account();
		const second = await application.auth.createToken(owner.user);
		const earlier = await application.auth.createPasswordResetToken(owner.user);
		const reset = await application.auth.createPasswordResetToken(owner.user);
		const other = await account();
		const otherReset = await application.auth.createPasswordResetToken(other.user);
		expect((await application.auth.resetPassword({ email: owner.user.email, token: reset.token, password: replacement }))?.id).toBe(owner.user.id);
		for (const token of [owner.token, second.token]) expect(await authenticate(token)).toBeNull();
		for (const token of [earlier.token, reset.token]) expect(await application.auth.resetPassword({ token, password })).toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password })).toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password: replacement })).not.toBeNull();
		expect(await authenticate(other.token)).not.toBeNull();
		expect(await application.auth.resetPassword({ token: otherReset.token, password: replacement })).not.toBeNull();
	});

	it('preserves credentials, sessions and recovery links after invalid input', async () => {
		const owner = await account();
		const reset = await application.auth.createPasswordResetToken(owner.user);
		const expired = await application.auth.createPasswordResetToken(owner.user, { expiresAt: new Date('2020-01-01T00:00:00Z') });
		expect(await application.auth.resetPassword({ token: 'invalid', password: replacement })).toBeNull();
		expect(await application.auth.resetPassword({ token: expired.token, password: replacement })).toBeNull();
		expect(await application.auth.resetPassword({ token: reset.token, email: 'different@example.test', password: replacement })).toBeNull();
		await expect(application.auth.resetPassword({ token: reset.token, password: 'short' })).rejects.toThrow();
		expect(await authenticate(owner.token)).not.toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password })).not.toBeNull();
		expect(await application.auth.resetPassword({ token: reset.token, password: replacement })).not.toBeNull();
	});

	it('honors the shared recovery proof deadlines in standalone and transactional issuance', async () => {
		const contract = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/password-reset-expiry-v1.json', import.meta.url), 'utf8'));
		expect(contract.version).toBe(1);
		const { user, token } = await account();
		const start = Date.now();
		const standard = await application.auth.createPasswordResetToken(user);
		const relative = await application.auth.createPasswordResetToken(user, { expiresInMs: contract.relativeMs });
		const finish = Date.now();
		for (const [proof, lifetime] of [[standard, contract.defaultMs], [relative, contract.relativeMs]] as const) {
			expect(proof.expiresAt.getTime()).toBeGreaterThanOrEqual(start + lifetime);
			expect(proof.expiresAt.getTime()).toBeLessThanOrEqual(finish + lifetime);
		}
		const expiresAt = new Date(contract.absoluteAt);
		const options = { expiresAt, expiresInMs: contract.relativeMs };
		const fixed = await application.db.transaction(transaction =>
			application.auth.createPasswordResetTokenInTransaction(user, transaction, options));
		expect(fixed?.expiresAt.toISOString()).toBe(expiresAt.toISOString());
		const stored = await PasswordResetToken.query(application.db.knex)
			.where({ tokenHash: PasswordResetToken.hashToken(fixed!.token) }).first();
		expect(stored?.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
		let rolledBack = '';
		await expect(application.db.transaction(async transaction => {
			const proof = await application.auth.createPasswordResetTokenInTransaction(user, transaction, options);
			rolledBack = proof!.token;
			throw new Error('Rollback prepared delivery');
		})).rejects.toThrow('Rollback prepared delivery');
		expect(rolledBack).toBeTruthy();
		expect(await application.auth.isPasswordResetTokenUsable(user, rolledBack)).toBe(false);
		for (const proof of [standard, relative, fixed!]) {
			expect(await application.auth.isPasswordResetTokenUsable(user, proof.token)).toBe(true);
		}
		const expired = await application.auth.createPasswordResetToken(user, { expiresAt: new Date(contract.expiredAt) });
		const immediate = await application.auth.createPasswordResetToken(user, { expiresInMs: 0 });
		for (const proof of [expired, immediate]) {
			expect(await application.auth.isPasswordResetTokenUsable(user, proof.token)).toBe(false);
			expect(await application.auth.resetPassword({ token: proof.token, password: replacement })).toBeNull();
		}
		expect(await authenticate(token)).not.toBeNull();
		expect((await application.auth.resetPassword({ token: fixed!.token, password: replacement }))?.id).toBe(user.id);
		expect(await application.auth.isPasswordResetTokenUsable(user, fixed!.token)).toBe(false);
	});

	it.each([true, false])('allows only one concurrent redemption, same link: %s', async sameLink => {
		const owner = await account();
		const first = await application.auth.createPasswordResetToken(owner.user);
		const second = sameLink ? first : await application.auth.createPasswordResetToken(owner.user);
		const results = await Promise.all([first, second].map(reset => application.auth.resetPassword({
			token: reset.token, email: owner.user.email, password: replacement,
		})));
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await authenticate(owner.token)).toBeNull();
	});

	it('changes passwords atomically and rejects an incorrect current password without revocation', async () => {
		const owner = await account();
		const second = await application.auth.createToken(owner.user);
		const reset = await application.auth.createPasswordResetToken(owner.user);
		expect(await application.auth.changePasswordProvider(owner.user, 'incorrect', replacement)).toBe(false);
		await expect(application.auth.changePasswordProvider(owner.user, password, 'short')).rejects.toThrow();
		expect(await authenticate(owner.token)).not.toBeNull();
		expect(await application.auth.changePasswordProvider(owner.user, password, replacement)).toBe(true);
		for (const token of [owner.token, second.token]) expect(await authenticate(token)).toBeNull();
		expect(await application.auth.resetPassword({ token: reset.token, password })).toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password: replacement })).not.toBeNull();
	});

	it('rolls back password and recovery writes if session revocation fails in SQL', async () => {
		const owner = await account();
		const reset = await application.auth.createPasswordResetToken(owner.user);
		await database.db.raw("CREATE TRIGGER reject_session_revocation BEFORE UPDATE ON auth_tokens FOR EACH ROW BEGIN IF NEW.revoked_at IS NOT NULL THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Test revocation failure'; END IF; END");
		try {
			await expect(application.auth.resetPassword({ token: reset.token, password: replacement })).rejects.toThrow('Test revocation failure');
		} finally {
			await database.db.raw('DROP TRIGGER reject_session_revocation');
		}
		expect(await authenticate(owner.token)).not.toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: owner.user.email, password })).not.toBeNull();
		expect(await application.auth.resetPassword({ token: reset.token, password: replacement })).not.toBeNull();
	});
});
