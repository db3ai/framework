import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken,
	TwoFactorCodeError, TwoFactorRequiredError, UserIdentity, totpCode, totpStep,
} from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-two-factor-model-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	table: string;
	identity: { name: string; email: string; password: string };
	otherIdentity: string;
	issuer: string;
	labels: { pending: string; confirmed: string };
	wrongProof: string;
	recoveryCodeCount: number;
};
let refusal: 'save' | 'delete' | undefined;
let deleteCalls = 0;

/** Records app-owned review metadata alongside each authenticator transition. */
class NotesTwoFactorModel extends AuthTwoFactor {
	static override table = fixture.table;
	declare auditLabel: string;
	declare auditWrites: number | null;

	/** Adds private, required fields populated by application behavior. */
	static override fields(field: FieldBuilder) {
		return {
			...super.fields(field),
			auditLabel: field.string({ column: 'audit_label', required: true, length: 64, trim: true, hidden: true }),
			auditWrites: field.integer({ column: 'audit_writes', required: true, unsigned: true, hidden: true }),
		};
	}

	/** Applies the app's rule within the factor save and supports a controlled test refusal. */
	override async save(): Promise<this> {
		this.auditLabel = this.confirmedAt ? fixture.labels.confirmed : fixture.labels.pending;
		this.auditWrites = (this.auditWrites ?? 0) + 1;
		if (refusal === 'save') throw new Error('Notes two-factor model rejected the save.');
		return super.save();
	}

	/** Runs application removal policy before Auth commits the enrollment deletion. */
	override async delete(...args: Parameters<AuthTwoFactor['delete']>): Promise<number> {
		assert.equal(this.recoveryCodes?.length, fixture.recoveryCodeCount - 1);
		deleteCalls++;
		if (refusal === 'delete') throw new Error('Notes two-factor model rejected removal.');
		return super.delete(...args);
	}
}

/** Preserves the configured table, model and test key across application restarts. */
function notesApp(key: string) {
	return new App({ config: { security: { key } }, auth: { twoFactorModel: NotesTwoFactorModel, providers: { password: true } } });
}

/** Loads the configured app record by the account already authorized by the host. */
function enrollment(app: App, userId: string) {
	return NotesTwoFactorModel.query(app.db.knex).where('userId', userId).first();
}

/** Confirms that normalized app fields persist and private factor data stays out of projections. */
async function auditRecord(app: App, userId: string, count: number, confirmed: boolean) {
	const record = await enrollment(app, userId);
	assert.ok(record);
	assert.equal(record.auditWrites, count);
	assert.equal(record.auditLabel, (confirmed ? fixture.labels.confirmed : fixture.labels.pending).trim());
	assert.equal(Boolean(record.confirmedAt), confirmed);
	assert.ok(record.createdAt);
	for (const name of ['auditLabel', 'auditWrites', 'secret', 'recoveryCodes']) {
		assert.equal(Object.hasOwn(record.toJSON(), name), false);
	}
	return record;
}

test('two-factor persistence runs the application model across the account lifecycle', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const key = Security.generateKey();
	let app = notesApp(key);
	try {
		await app.db.install(UserIdentity, AuthProvider, AuthToken, PasswordLoginAttempt, PasswordResetToken, NotesTwoFactorModel);
		const { user } = await app.auth.registerWithPassword(fixture.identity);
		const userId = String(user.id);
		/** Counts the account's sessions independently of sign-in and model callbacks. */
		async function sessionCount() {
			return Number(await AuthToken.query(app.db.knex).where('userId', userId).count());
		}
		const first = await app.auth.startTwoFactor(user, { issuer: fixture.issuer });
		const pending = await auditRecord(app, userId, 1, false);
		assert.equal(await enrollment(app, fixture.otherIdentity), null);
		refusal = 'save';
		await assert.rejects(app.auth.startTwoFactor(user, { issuer: fixture.issuer }), /rejected the save/);
		assert.equal((await auditRecord(app, userId, 1, false)).id, pending.id);
		assert.equal(deleteCalls, 0);
		refusal = undefined;
		const codes = await app.auth.confirmTwoFactor(user, totpCode(first.secret, totpStep()));
		assert.equal(codes.length, fixture.recoveryCodeCount);
		const confirmed = await auditRecord(app, userId, 2, true);
		assert.equal(confirmed.id, pending.id);
		const initialSessions = await sessionCount();
		let challenge: string | undefined;
		await assert.rejects(app.auth.issueTokenForPassword(fixture.identity), error => {
			assert.ok(error instanceof TwoFactorRequiredError);
			challenge = error.challenge;
			return true;
		});
		assert.ok(challenge);
		await auditRecord(app, userId, 3, true);
		await assert.rejects(app.auth.completeTwoFactor(challenge, fixture.wrongProof), TwoFactorCodeError);
		assert.equal((await auditRecord(app, userId, 4, true)).secret?.failures, 1);
		assert.equal(await sessionCount(), initialSessions);

		await app.close();
		app = notesApp(key);
		refusal = 'save';
		await assert.rejects(app.auth.completeTwoFactor(challenge, codes[0]!), /rejected the save/);
		assert.equal((await auditRecord(app, userId, 4, true)).secret?.failures, 1);
		assert.equal((await app.auth.twoFactorStatus(user)).recoveryCodesLeft, fixture.recoveryCodeCount);
		assert.equal(await sessionCount(), initialSessions);

		refusal = undefined;
		const issued = await app.auth.completeTwoFactor(challenge, codes[0]!);
		assert.equal((await app.auth.authenticateToken(issued.token))?.id, user.id);
		await assert.rejects(app.auth.completeTwoFactor(challenge, codes[1]!), TwoFactorCodeError);
		await auditRecord(app, userId, 5, true);
		assert.equal(await sessionCount(), initialSessions + 1);
		assert.equal((await app.auth.twoFactorStatus(user)).recoveryCodesLeft, fixture.recoveryCodeCount - 1);

		const replacement = await app.auth.regenerateRecoveryCodes(user, codes[1]!);
		assert.equal(replacement.length, fixture.recoveryCodeCount);
		const refreshed = await auditRecord(app, userId, 6, true);
		assert.equal(refreshed.confirmedAt?.getTime(), confirmed.confirmedAt?.getTime());
		refusal = 'delete';
		await assert.rejects(app.auth.disableTwoFactor(user, replacement[0]!), /rejected removal/);
		assert.equal((await app.auth.twoFactorStatus(user)).recoveryCodesLeft, fixture.recoveryCodeCount);
		await auditRecord(app, userId, 6, true);
		refusal = undefined;
		await app.auth.disableTwoFactor(user, replacement[0]!);
		assert.equal(deleteCalls, 2);
		assert.equal(await enrollment(app, userId), null);
		assert.equal((await app.auth.issueTokenForPassword(fixture.identity)).user.id, user.id);
	} finally {
		refusal = undefined;
		await app.close();
	}
});
