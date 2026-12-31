import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AuthProvider, AuthToken, PasswordLoginAttempt, UserIdentity } from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-session-model-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	table: string;
	identity: { name: string; email: string; password: string };
	label: { onIssue: string; onUsage: string };
	device: { name: string; rejectedName: string; acceptedIp: string; rejectedIp: string };
	otherIdentity: string;
};

/** Records app audit data as part of the same write that issues or uses a bearer. */
class NotesSessionModel extends AuthToken {
	static override table = fixture.table;
	declare auditLabel: string;

	/** Requires an app-owned label and keeps it private when the record is projected. */
	static override fields(field: FieldBuilder) {
		return {
			...super.fields(field),
			auditLabel: field.string({ column: 'audit_label', required: true, length: 64, trim: true, hidden: true }),
		};
	}

	/** Derives the app label and cancels disallowed fixture writes before calling ActiveRecord. */
	override async save(): Promise<this> {
		this.auditLabel = this.lastUsedAt ? fixture.label.onUsage : fixture.label.onIssue;
		if (this.name === fixture.device.rejectedName || this.ipAddress === fixture.device.rejectedIp) {
			throw new Error('Notes session model rejected the write.');
		}
		return super.save();
	}
}

/** Configures the host's session model on every open of the same fixture database. */
function notesApp() {
	return new App({ auth: { tokenModel: NotesSessionModel, providers: { password: true } } });
}

test('session persistence runs the application record model during issuance and use', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	let app = notesApp();
	try {
		await app.db.install(UserIdentity, AuthProvider, PasswordLoginAttempt, NotesSessionModel);
		const opened = await app.auth.registerWithPassword(fixture.identity, { name: fixture.device.name, expiresAt: null });
		const read = () => NotesSessionModel.query(app.db.knex).where('id', opened.sessionId).where('userId', opened.user.id).first();
		const initial = await read();
		assert.ok(initial);
		assert.equal(initial.auditLabel, fixture.label.onIssue.trim());
		assert.equal(initial.expiresAt, null);
		assert.equal(initial.lastUsedAt, null);
		assert.equal(Object.hasOwn(initial.toJSON(), 'auditLabel'), false);
		assert.equal(Object.hasOwn(initial.toJSON(), 'tokenHash'), false);
		await assert.rejects(app.auth.createToken(opened.user, { name: fixture.device.rejectedName }), /session model rejected/);
		assert.equal((await app.auth.tokensFor(opened.user)).length, 1);

		await app.close();
		app = notesApp();
		assert.equal(await NotesSessionModel.query(app.db.knex).where('id', opened.sessionId).where('userId', fixture.otherIdentity).first(), null);
		await assert.rejects(app.auth.authenticateToken(opened.token, { ipAddress: fixture.device.rejectedIp }), /session model rejected/);
		const refused = await read();
		assert.ok(refused);
		assert.equal(refused.auditLabel, fixture.label.onIssue.trim());
		assert.equal(refused.lastUsedAt, null);
		assert.equal(refused.ipAddress, null);

		assert.equal((await app.auth.authenticateToken(opened.token, { ipAddress: fixture.device.acceptedIp }))?.id, opened.user.id);
		const used = await read();
		assert.ok(used?.lastUsedAt);
		assert.equal(used.auditLabel, fixture.label.onUsage.trim());
		assert.equal(used.ipAddress, fixture.device.acceptedIp);
		await app.auth.revokeToken(opened.user, opened.sessionId);
		assert.equal(await app.auth.authenticateToken(opened.token), null);
	} finally {
		await app.close();
	}
});
