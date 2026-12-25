import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken, UserIdentity } from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-provider-model-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	table: string;
	identity: { name: string; email: string; password: string };
	replacementPassword: string;
	otherIdentity: string;
	labels: { linked: string; used: string };
	provider: {
		name: string; subject: string; linkProof: string; refreshProof: string; rejectedProof: string;
		rejectedEnrollmentProof: string; rejectedEmail: string; linkLabel: string; refreshLabel: string;
		rejectedLabel: string; raceProof: string; raceSubject: string; raceEmail: string;
	};
};

let rejectPasswordWrite = false;

/** Persists private application audit metadata alongside each verified provider write. */
class NotesProviderModel extends AuthProvider {
	static override table = fixture.table;
	declare auditLabel: string;

	/** Extends the provider table with a required field that has no SQL fallback. */
	static override fields(field: FieldBuilder) {
		return {
			...super.fields(field),
			auditLabel: field.string({ column: 'audit_label', required: true, length: 64, trim: true, hidden: true }),
		};
	}

	/** Initializes the audit field and exercises failure before the provider write. */
	override async save(): Promise<this> {
		this.auditLabel = this.lastLoginAt ? fixture.labels.used : fixture.labels.linked;
		if (this.label === fixture.provider.rejectedLabel || this.provider === 'password' && rejectPasswordWrite) {
			throw new Error('Notes provider model rejected the write.');
		}
		return super.save();
	}
}

/** Verifies only synthetic proofs while exercising the normal provider model path. */
async function verify(input: unknown) {
	const p = fixture.provider;
	const common = { provider: p.name, providerUserId: p.subject, email: fixture.identity.email };
	if (input === p.linkProof) return { ...common, label: p.linkLabel };
	if (input === p.refreshProof) return { ...common, label: p.refreshLabel };
	if (input === p.rejectedProof) return { ...common, label: p.rejectedLabel };
	if (input === p.rejectedEnrollmentProof) return {
		...common, providerUserId: p.rejectedEmail, email: p.rejectedEmail, label: p.rejectedLabel,
	};
	if (input === p.raceProof) return {
		...common, providerUserId: p.raceSubject, email: p.raceEmail, label: p.linkLabel,
	};
	return null;
}

/** Opens Auth with the same provider model and synthetic driver after a restart. */
function notesApp(key: string) {
	return new App({
		config: { security: { key } },
		auth: {
			providerModel: NotesProviderModel,
			providers: { password: true, [fixture.provider.name]: { provider: fixture.provider.name, verify } },
		},
	});
}

/** Loads the app's typed model for an account and its provider namespace. */
async function providerRecord(app: App, userId: string, provider: string) {
	return NotesProviderModel.query(app.db.knex).where('userId', userId).where('provider', provider).first();
}

test('provider persistence runs the application model on verified sign-in and credential changes', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const key = Security.generateKey();
	const p = fixture.provider;
	const onLink = fixture.labels.linked.trim();
	const onUse = fixture.labels.used.trim();
	let app = notesApp(key);
	try {
		await app.db.install(UserIdentity, AuthToken, NotesProviderModel, PasswordLoginAttempt, PasswordResetToken, AuthTwoFactor);
		const issued = await app.auth.registerWithPassword(fixture.identity);
		const userId = String(issued.user.id);
		const credential = await providerRecord(app, userId, 'password');
		assert.equal(credential?.auditLabel, onLink);
		assert.ok(await credential?.verifyPassword(fixture.identity.password));
		assert.equal(Object.hasOwn(credential!.toJSON(), 'password'), false);

		assert.ok(await app.auth.linkProvider(issued.user, p.name, p.linkProof));
		const original = await providerRecord(app, userId, p.name);
		assert.equal(original?.auditLabel, onLink);
		assert.equal(original?.lastLoginAt, null);
		assert.equal(Object.hasOwn(original!.toJSON(), 'auditLabel'), false);
		assert.equal(await NotesProviderModel.query(app.db.knex)
			.where('id', original!.id).where('userId', fixture.otherIdentity).first(), null);
		await app.close();
		app = notesApp(key);

		const external = await app.auth.issueTokenForProvider(p.name, p.refreshProof);
		assert.equal(external?.user.id, issued.user.id);
		const used = await providerRecord(app, userId, p.name);
		assert.equal(used?.auditLabel, onUse);
		assert.equal(used?.label, p.refreshLabel);
		assert.ok(used?.lastLoginAt);
		await assert.rejects(app.auth.issueTokenForProvider(p.name, p.rejectedProof), /provider model rejected/);
		const refused = await providerRecord(app, userId, p.name);
		assert.equal(refused?.label, used.label);
		assert.equal(refused?.lastLoginAt?.getTime(), used.lastLoginAt.getTime());
		assert.equal(refused?.auditLabel, onUse);
		await assert.rejects(app.auth.issueTokenForProvider(p.name, p.rejectedEnrollmentProof), /provider model rejected/);
		assert.equal(await UserIdentity.query(app.db.knex).where('email', p.rejectedEmail).first(), null);

		const signedIn = await app.auth.issueTokenForPassword(fixture.identity);
		assert.equal(signedIn?.user.id, issued.user.id);
		assert.equal((await providerRecord(app, userId, 'password'))?.auditLabel, onUse);
		rejectPasswordWrite = true;
		await assert.rejects(app.auth.changePasswordProvider(issued.user, fixture.identity.password, fixture.replacementPassword), /provider model rejected/);
		rejectPasswordWrite = false;
		assert.ok(await (await providerRecord(app, userId, 'password'))?.verifyPassword(fixture.identity.password));
		assert.equal((await app.auth.authenticateToken(signedIn!.token))?.id, issued.user.id);
		assert.equal(await app.auth.changePasswordProvider(issued.user, fixture.identity.password, fixture.replacementPassword), true);
		assert.ok(await (await providerRecord(app, userId, 'password'))?.verifyPassword(fixture.replacementPassword));
		assert.equal(await app.auth.authenticateToken(signedIn!.token), null);

		const reset = await app.auth.createPasswordResetToken(issued.user);
		const recovery = { token: reset.token, password: fixture.identity.password };
		rejectPasswordWrite = true;
		await assert.rejects(app.auth.resetPassword(recovery), /provider model rejected/);
		rejectPasswordWrite = false;
		assert.ok(await app.auth.isPasswordResetTokenUsable(issued.user, reset.token));
		assert.ok(await (await providerRecord(app, userId, 'password'))?.verifyPassword(fixture.replacementPassword));
		assert.equal((await app.auth.resetPassword(recovery))?.id, issued.user.id);
		assert.equal(await app.auth.isPasswordResetTokenUsable(issued.user, reset.token), false);

		const [first, second] = await Promise.all([
			app.auth.issueTokenForProvider(p.name, p.raceProof),
			app.auth.issueTokenForProvider(p.name, p.raceProof),
		]);
		assert.ok(first && second);
		assert.equal(first.user.id, second.user.id);
		assert.equal((await NotesProviderModel.query(app.db.knex).where('providerUserId', p.raceSubject).all()).length, 1);
	} finally {
		rejectPasswordWrite = false;
		await app.close();
	}
});
