import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken, ScryptPasswordHash, UserIdentity,
	type PasswordHash,
} from '@db3.ai/app/auth';
import { App } from '@db3.ai/app/server';

type Identity = { name: string; email: string; password: string };
const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-password-hash-v1.json', import.meta.url), 'utf8')) as {
	version: number; marker: string; legacy: Identity; current: Identity;
	unknownEmail: string; wrongPassword: string; changedPassword: string; recoveredPassword: string;
};

/** Simulates an application credential format while retaining real bounded scrypt. */
class NotesPasswordHash implements PasswordHash {
	private readonly underlying = new ScryptPasswordHash();
	taggedChecks = 0;

	/** Adds the application's marker to newly written credentials. */
	async hash(plaintext: string): Promise<string> {
		return fixture.marker + await this.underlying.hash(plaintext);
	}

	/** Verifies both the application's format and an earlier default credential. */
	verify(plaintext: string, encoded: string): Promise<boolean> {
		if (encoded.startsWith(fixture.marker)) {
			this.taggedChecks += 1;
			encoded = encoded.slice(fixture.marker.length);
		}
		return this.underlying.verify(plaintext, encoded);
	}
}

/** Reads a private verifier from the disposable test database for format assertions. */
async function storedCredential(app: App, email: string): Promise<string> {
	const row = await app.db.knex(AuthProvider.table).select('password')
		.where({ provider: 'password', provider_user_id: email }).first();
	assert.ok(typeof row?.password === 'string');
	return row.password;
}

test('application password verification accepts prior credential formats', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	let app = new App();
	try {
		await app.db.install(UserIdentity, AuthToken, AuthProvider, PasswordLoginAttempt, PasswordResetToken, AuthTwoFactor);
		const legacy = await app.auth.registerWithPassword(fixture.legacy);
		const earlierCredential = await storedCredential(app, fixture.legacy.email);
		assert.ok(earlierCredential.startsWith('scrypt$'));
		await app.close();
		const provider = new NotesPasswordHash();
		app = new App({ auth: { passwordHash: provider } });
		assert.equal((await app.auth.issueTokenForPassword(fixture.legacy))?.user.id, legacy.user.id);
		assert.ok((await storedCredential(app, fixture.legacy.email)) === earlierCredential);
		const initialChecks = provider.taggedChecks;
		assert.equal(await app.auth.issueTokenForPassword({ email: fixture.unknownEmail, password: fixture.wrongPassword }), null);
		assert.equal(provider.taggedChecks, initialChecks + 1);

		const current = await app.auth.registerWithPassword(fixture.current);
		assert.ok((await storedCredential(app, fixture.current.email)).startsWith('scrypt$'));
		const imported = await app.auth.hashPassword(fixture.current.password);
		assert.ok(imported.startsWith(fixture.marker));
		// Simulate an existing application's credential import in the disposable test schema.
		await app.db.knex(AuthProvider.table).where({ provider: 'password', user_id: current.user.id })
			.update({ password: imported });
		assert.equal(await app.auth.issueTokenForPassword({ email: fixture.current.email, password: fixture.wrongPassword }), null);
		assert.equal((await app.auth.issueTokenForPassword(fixture.current))?.user.id, current.user.id);
		assert.ok((await storedCredential(app, fixture.current.email)) === imported);
		assert.equal(await app.auth.changePasswordProvider(current.user, fixture.current.password, fixture.changedPassword), true);
		assert.equal(await app.auth.authenticateToken(current.token), null);
		assert.ok((await storedCredential(app, fixture.current.email)).startsWith('scrypt$'));
		assert.equal(await app.auth.issueTokenForPassword(fixture.current), null);
		const changed = await app.auth.issueTokenForPassword({ email: fixture.current.email, password: fixture.changedPassword });
		assert.equal(changed?.user.id, current.user.id);

		const reset = await app.auth.createPasswordResetToken(current.user);
		assert.equal((await app.auth.resetPassword({ token: reset.token, password: fixture.recoveredPassword }))?.id, current.user.id);
		assert.equal(await app.auth.authenticateToken(changed!.token), null);
		const recoveredCredential = await storedCredential(app, fixture.current.email);
		assert.ok(recoveredCredential.startsWith('scrypt$'));
		assert.ok(await app.auth.verifyPassword(fixture.recoveredPassword, recoveredCredential));
		assert.ok((await app.auth.hashPassword(fixture.recoveredPassword)).startsWith(fixture.marker));
		const recovered = await app.auth.issueTokenForPassword({ email: fixture.current.email, password: fixture.recoveredPassword });
		assert.equal(recovered?.user.id, current.user.id);
	} finally {
		await app.close();
	}
});
