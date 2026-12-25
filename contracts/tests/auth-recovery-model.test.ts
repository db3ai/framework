import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken, UserIdentity } from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-recovery-model-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	table: string;
	identity: { name: string; email: string; password: string };
	replacementPassword: string;
	otherIdentity: string;
	label: string;
	deadline: string;
};

let rejectCreation = false;

/** Records an app-owned note on an issued recovery proof. */
class NotesRecoveryModel extends PasswordResetToken {
	static override table = fixture.table;
	declare auditLabel: string;

	/** Adds a required private field that is populated by the model lifecycle. */
	static override fields(field: FieldBuilder) {
		return {
			...super.fields(field),
			expiresAt: field.timestamp({ column: 'expires_at', required: true, precision: 3 }),
			auditLabel: field.string({ column: 'audit_label', required: true, length: 64, trim: true, hidden: true }),
		};
	}

	/** Saves normalized app data with the proof or returns the fixture's refusal. */
	override async save(): Promise<this> {
		this.auditLabel = fixture.label;
		if (rejectCreation) throw new Error('Notes recovery model rejected creation.');
		return super.save();
	}
}

/** Opens the application with the configured proof model and the same local security key. */
function notesApp(key: string) {
	return new App({
		config: { security: { key } },
		auth: { passwordResetTokenModel: NotesRecoveryModel, providers: { password: true } },
	});
}

/** Looks up an internal proof record within the account already authorized by the host. */
function recoveryRecord(app: App, userId: string, token: string) {
	return NotesRecoveryModel.query(app.db.knex)
		.where('userId', userId).where('tokenHash', NotesRecoveryModel.hashToken(token)).first();
}

test('recovery persistence runs the app model on the proof issuance transaction', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const key = Security.generateKey();
	const deadline = new Date(fixture.deadline);
	let app = notesApp(key);
	try {
		await app.db.install(UserIdentity, AuthProvider, AuthToken, PasswordLoginAttempt, AuthTwoFactor, NotesRecoveryModel);
		const original = await app.auth.registerWithPassword(fixture.identity);
		const userId = String(original.user.id);
		rejectCreation = true;
		await assert.rejects(app.auth.createPasswordResetToken(original.user, { expiresAt: deadline }), /model rejected creation/);
		rejectCreation = false;
		assert.equal((await NotesRecoveryModel.query(app.db.knex).where('userId', userId).all()).length, 0);

		let rolledBackToken: string | undefined;
		await assert.rejects(app.db.transaction(async transaction => {
			const proof = await app.auth.createPasswordResetTokenInTransaction(original.user, transaction, { expiresAt: deadline });
			rolledBackToken = proof?.token;
			throw new Error('Notes fixture rolled back delivery.');
		}), /rolled back delivery/);
		assert.ok(rolledBackToken);
		assert.equal(await recoveryRecord(app, userId, rolledBackToken), null);
		assert.equal(await app.auth.isPasswordResetTokenUsable(original.user, rolledBackToken), false);

		const proof = await app.auth.createPasswordResetToken(original.user, { expiresAt: deadline });
		assert.equal(proof.expiresAt.getTime(), deadline.getTime());
		assert.equal(await recoveryRecord(app, fixture.otherIdentity, proof.token), null);
		await app.close();
		app = notesApp(key);
		const saved = await recoveryRecord(app, userId, proof.token);
		assert.ok(saved);
		assert.equal(saved.auditLabel, fixture.label.trim());
		assert.equal(saved.expiresAt?.getTime(), deadline.getTime());
		assert.equal(saved.usedAt, null);
		assert.equal(Object.hasOwn(saved.toJSON(), 'auditLabel'), false);
		assert.ok(!JSON.stringify(saved.toJSON()).includes(proof.token));
		assert.ok(await app.auth.isPasswordResetTokenUsable(original.user, proof.token));

		const request = { token: proof.token, password: fixture.replacementPassword };
		assert.equal((await app.auth.resetPassword(request))?.id, original.user.id);
		assert.equal(await app.auth.resetPassword(request), null);
		assert.equal(await app.auth.authenticateToken(original.token), null);
		const consumed = await recoveryRecord(app, userId, proof.token);
		assert.ok(consumed?.usedAt);
		assert.equal(consumed.auditLabel, saved.auditLabel);
	} finally {
		rejectCreation = false;
		await app.close();
	}
});
