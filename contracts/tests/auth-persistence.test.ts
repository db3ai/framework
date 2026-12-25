import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken,
	TwoFactorRequiredError, UserIdentity, totpCode, totpStep,
} from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-persistence-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	identity: { name: string; email: string; password: string };
	replacementPassword: string;
	provider: { name: string; subject: string; proof: string };
	tables: { providers: string; sessions: string; recovery: string; secondFactors: string };
	recordPurpose: { initial: string; updated: string };
};

/** Adds the Notes-owned private purpose to an authentication record. */
function purpose(field: FieldBuilder) {
	return field.string({ column: 'record_purpose', default: fixture.recordPurpose.initial, hidden: true });
}

/** Stores the built-in password credential and external provider links in the app's model. */
class NotesProvider extends AuthProvider {
	static override table = fixture.tables.providers;

	/** Composes the provider's canonical fields with the private app field. */
	static override fields(field: FieldBuilder) { return { ...super.fields(field), purpose: purpose(field) }; }
}

/** Keeps bearer sessions in the app's table and preserves private metadata across revocation. */
class NotesSession extends AuthToken {
	static override table = fixture.tables.sessions;

	/** Composes the token's canonical fields with the private app field. */
	static override fields(field: FieldBuilder) { return { ...super.fields(field), purpose: purpose(field) }; }
}

/** Stores recovery proofs using the app's model during issuance and redemption. */
class NotesRecovery extends PasswordResetToken {
	static override table = fixture.tables.recovery;

	/** Composes the recovery proof's canonical fields with the private app field. */
	static override fields(field: FieldBuilder) { return { ...super.fields(field), purpose: purpose(field) }; }
}

/** Places encrypted authenticator state and used-code tracking in the app's model. */
class NotesFactor extends AuthTwoFactor {
	static override table = fixture.tables.secondFactors;

	/** Composes the authenticator's canonical fields with the private app field. */
	static override fields(field: FieldBuilder) { return { ...super.fields(field), purpose: purpose(field) }; }
}

/** Creates a fresh application with the same persistence configuration and a synthetic verifier. */
function notesApp(key: string) {
	return new App({
		config: { security: { key } },
		auth: {
			providerModel: NotesProvider,
			tokenModel: NotesSession,
			passwordResetTokenModel: NotesRecovery,
			twoFactorModel: NotesFactor,
			providers: {
				password: true,
				[fixture.provider.name]: {
					provider: fixture.provider.name,
					/** Simulates the provider's successful proof for this synthetic account. */
					async verify(proof: unknown) {
						if (proof !== fixture.provider.proof) return null;
						return {
							provider: fixture.provider.name,
							providerUserId: fixture.provider.subject,
							email: fixture.identity.email,
						};
					},
				},
			},
		},
	});
}

test('app-owned authentication models preserve scoped state across reopening and recovery', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const key = Security.generateKey();
	let app = notesApp(key);
	try {
		await app.db.install(UserIdentity, PasswordLoginAttempt, NotesProvider, NotesSession, NotesRecovery, NotesFactor);
		const issued = await app.auth.registerWithPassword(fixture.identity, { name: 'Notes device' });
		const link = await app.auth.linkProvider(issued.user, fixture.provider.name, fixture.provider.proof);
		assert.ok(link?.id);
		const disposable = await app.auth.createToken(issued.user, { name: 'Retired device' });
		const setup = await app.auth.startTwoFactor(issued.user, { issuer: 'Notes fixture' });
		const codes = await app.auth.confirmTwoFactor(issued.user, totpCode(setup.secret, totpStep() - 1));
		const reset = await app.auth.createPasswordResetToken(issued.user);
		for (const table of Object.values(fixture.tables)) {
			const rows = await app.db.knex(table).where('user_id', issued.user.id).select('record_purpose');
			assert.ok(rows.length > 0, table + ' contains app-owned records');
			assert.ok(rows.every(row => row.record_purpose === fixture.recordPurpose.initial));
			await app.db.knex(table).where('user_id', issued.user.id).update({ record_purpose: fixture.recordPurpose.updated });
		}
		for (const model of [AuthProvider, AuthToken, PasswordResetToken, AuthTwoFactor]) {
			assert.equal(await app.db.knex.schema.hasTable(model.table), false);
		}
		await app.close();
		app = notesApp(key);
		const current = await app.auth.authenticateToken(issued.token);
		assert.ok(current);
		assert.equal(current.id, issued.user.id);
		const links = await app.auth.providersFor(current);
		assert.deepEqual(links.map(row => row.provider).sort(), [fixture.provider.name, 'password']);
		assert.ok(links.every(row => row instanceof NotesProvider && row.get('purpose') === fixture.recordPurpose.updated));
		const sessions = await app.auth.tokensFor(current);
		assert.equal(sessions.length, 2);
		assert.ok(sessions.every(row => row instanceof NotesSession && row.get('purpose') === fixture.recordPurpose.updated));
		assert.ok(sessions.every(row => !Object.hasOwn(row.toJSON(), 'purpose') && !Object.hasOwn(row.toJSON(), 'tokenHash')));
		assert.equal(await app.auth.revokeToken(current, disposable.sessionId), true);
		assert.equal(await app.auth.authenticateToken(disposable.token), null);
		assert.equal(await app.auth.isPasswordResetTokenUsable(current, reset.token), true);
		assert.equal((await app.auth.resetPassword({ token: reset.token, password: fixture.replacementPassword }))?.id, current.id);
		assert.equal(await app.auth.isPasswordResetTokenUsable(current, reset.token), false);
		assert.equal(await app.auth.authenticateToken(issued.token), null);
		assert.deepEqual(await app.auth.twoFactorStatus(current), { enabled: true, recoveryCodesLeft: codes.length });

		let pending: TwoFactorRequiredError | undefined;
		await assert.rejects(app.auth.issueTokenForPassword({
			email: fixture.identity.email, password: fixture.replacementPassword,
		}), error => {
			if (!(error instanceof TwoFactorRequiredError)) return false;
			pending = error;
			return true;
		});
		assert.ok(pending);
		const signedIn = await app.auth.completeTwoFactor(pending.challenge, codes[0]!);
		assert.equal(signedIn.user.id, current.id);
		assert.deepEqual(await app.auth.twoFactorStatus(current), { enabled: true, recoveryCodesLeft: codes.length - 1 });
		const stored = await app.db.knex(fixture.tables.secondFactors).where('user_id', current.id).first();
		assert.equal(stored.record_purpose, fixture.recordPurpose.updated);
		assert.ok(!stored.secret.includes(setup.secret));
	} finally {
		await app.close();
	}
});
