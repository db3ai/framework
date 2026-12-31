import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken, UserIdentity } from '@db3.ai/app/auth';
import { App } from '@db3.ai/app/server';

type Credentials = { name: string; email: string; password: string };

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-password-provider-v1.json', import.meta.url), 'utf8')) as {
	version: number; issuer: string; subject: string; unenrolledEmail: string;
	legacy: Credentials; managed: Credentials; wrongPassword: string;
};

/** Simulates one external credential directory while leaving identity and session persistence to Auth. */
const directory = {
	provider: fixture.issuer,
	/** Returns the directory subject only for the fixture account's exact proof. */
	async verify(input: unknown) {
		const { email, password } = input as Credentials;
		if (email !== fixture.managed.email || password !== fixture.managed.password) return null;
		return { provider: fixture.issuer, providerUserId: fixture.subject, email, name: fixture.managed.name };
	},
};

test('application-owned password providers reuse the account and session contract', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const standard = new App();
	const delegated = new App({ auth: { providers: { password: directory, alternate: directory } } });
	try {
		await standard.db.install(UserIdentity, AuthToken, AuthProvider, PasswordLoginAttempt, PasswordResetToken, AuthTwoFactor);
		const legacy = await standard.auth.registerWithPassword(fixture.legacy);
		assert.ok(delegated.auth.configuredProviders().includes('password'));
		assert.equal(await delegated.auth.issueTokenForPassword(fixture.legacy), null);
		assert.equal((await delegated.auth.authenticateToken(legacy.token))?.id, legacy.user.id);
		assert.equal(await delegated.auth.issueTokenForPassword({ ...fixture.managed, password: fixture.wrongPassword }), null);
		assert.equal(await delegated.db.knex(UserIdentity.table).where({ email: fixture.managed.email }).first(), undefined);
		await assert.rejects(() => delegated.auth.registerWithPassword({ ...fixture.managed, email: fixture.unenrolledEmail }), { name: 'AuthProviderNotConfiguredError' });
		assert.equal(await delegated.db.knex(UserIdentity.table).where({ email: fixture.unenrolledEmail }).first(), undefined);

		const verified = await delegated.auth.authenticatePassword(fixture.managed);
		assert.ok(verified);
		assert.deepEqual(await delegated.auth.tokensFor(verified), []);
		const issued = await delegated.auth.issueTokenForPassword(fixture.managed);
		assert.equal(issued?.user.id, verified.id);
		assert.equal((await delegated.auth.authenticateToken(issued!.token))?.id, verified.id);
		const link = await delegated.db.knex(AuthProvider.table).where({ user_id: verified.id, provider: 'password' }).first();
		assert.equal(link.providerUserId ?? link.provider_user_id, fixture.subject);
		assert.equal(link.password, null);

		await assert.rejects(() => delegated.auth.setPasswordProvider(verified, fixture.managed.password), { name: 'AuthProviderNotConfiguredError' });
		assert.equal(await standard.auth.issueTokenForPassword(fixture.managed), null);
		assert.equal((await standard.auth.issueTokenForPassword(fixture.legacy))?.user.id, legacy.user.id);
		await assert.rejects(() => delegated.auth.unlinkProvider(verified, link.id), { name: 'AuthLastProviderError' });
		await delegated.auth.linkProvider(verified, 'alternate', fixture.managed);
		assert.equal(await delegated.auth.unlinkProvider(verified, link.id), true);
		assert.equal(await delegated.auth.issueTokenForLinkedProvider('password', fixture.managed), null);
		assert.deepEqual((await delegated.auth.providersFor(verified)).map(item => item.provider), ['alternate']);
	} finally {
		await Promise.all([standard.close(), delegated.close()]);
	}
});
