import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	AuthMergeError, AuthProvider, AuthToken, AuthTwoFactor, PasswordLoginAttempt, PasswordResetToken, UserIdentity,
	type IssuedAuthToken,
} from '@db3.ai/app/auth';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/auth-request-scope-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	owner: string;
	peer: string;
	unissuedBearer: string;
	initialAddress: string;
	repeatAddress: string;
	nextRequestAddress: string;
};

/** Verifies both the returned identity and the session exposed to this request. */
async function expectScopedSession(app: App, issued: IssuedAuthToken, ipAddress: string) {
	assert.equal((await app.auth.authenticateToken(issued.token, { ipAddress }))?.id, issued.user.id);
	assert.equal(app.auth.user?.id, issued.user.id);
	assert.equal(String(app.auth.token?.id), issued.sessionId);
}

/** Reads device activity from the saved session and bypasses the request cache. */
async function expectScopedAddress(app: App, issued: IssuedAuthToken, ipAddress: string) {
	const sessions = await app.auth.tokensFor(issued.user);
	assert.equal(sessions.find(session => String(session.id) === issued.sessionId)?.ipAddress, ipAddress);
}

test('request-scoped bearer checks coalesce, retry and observe committed revocation', async () => {
	assert.equal(fixture.version, 1);
	const database = new URL(process.env.DATABASE_URL ?? '');
	assert.equal(database.hostname, '127.0.0.1');
	assert.match(database.pathname, /^\/db3_authrecords_[a-f\d]+$/);
	const app = new App({ config: { security: { key: Security.generateKey() } }, auth: { providers: { password: true } } });
	try {
		await app.db.install(UserIdentity, AuthProvider, AuthToken, PasswordLoginAttempt, PasswordResetToken, AuthTwoFactor);
		const password = 'Shared request scope password!';
		const owner = await app.auth.registerWithPassword({ name: 'Request owner', email: fixture.owner, password });
		const peer = await app.auth.registerWithPassword({ name: 'Request peer', email: fixture.peer, password });
		const db = app.db.knex;
		await db.raw('CREATE TABLE scope_verifications (session_id VARCHAR(26) NOT NULL)');
		await db.raw('CREATE TRIGGER observe_scope_verification AFTER UPDATE ON auth_tokens '
			+ 'FOR EACH ROW INSERT INTO scope_verifications (session_id) VALUES (NEW.id)');

		await app.requestContext.run(async () => {
			await Promise.all([
				expectScopedSession(app, owner, fixture.initialAddress),
				expectScopedSession(app, owner, fixture.initialAddress),
			]);
			await expectScopedSession(app, peer, fixture.initialAddress);
			await expectScopedSession(app, owner, fixture.repeatAddress);
			await expectScopedAddress(app, owner, fixture.initialAddress);
			const [writes] = await db('scope_verifications').where('session_id', owner.sessionId).count({ total: '*' });
			assert.equal(Number(writes?.total), 1);

			await app.requestContext.run(() => expectScopedSession(app, owner, fixture.nextRequestAddress));
			await expectScopedSession(app, owner, fixture.repeatAddress);
			await expectScopedAddress(app, owner, fixture.nextRequestAddress);

			await app.requestContext.run(async () => {
				assert.equal(await app.auth.authenticateToken(fixture.unissuedBearer), null);
				await db.raw('RENAME TABLE auth_tokens TO scope_auth_tokens_paused');
				try {
					assert.equal(await app.auth.authenticateToken(fixture.unissuedBearer), null);
					await assert.rejects(app.auth.authenticateToken(owner.token), { code: 'ER_NO_SUCH_TABLE' });
				} finally {
					await db.raw('RENAME TABLE scope_auth_tokens_paused TO auth_tokens');
				}
				await expectScopedSession(app, owner, fixture.nextRequestAddress);
			});

			await db('auth_tokens').where('id', owner.sessionId)
				.update({ created_at: db.raw('UTC_TIMESTAMP(3) - INTERVAL 2 HOUR') });
			await assert.rejects(app.auth.mergeUsers(String(owner.user.id), peer.user, {
				sessions: { sourceToken: owner.token, destinationToken: peer.token, maxAgeMs: 60_000 },
				/** Refuses to move fixture data if the stale session reaches the merge. */
				moveData: async () => { throw new Error('Stale session reached account merge.'); },
			}), { name: AuthMergeError.name, reason: 'sessions' });
			await expectScopedSession(app, owner, fixture.repeatAddress);

			assert.equal(await app.auth.revokeCurrentToken(), true);
			assert.equal(await app.auth.authenticateToken(owner.token), null);
			assert.equal(app.auth.user, null);
			assert.equal(app.auth.token, null);
			await expectScopedSession(app, peer, fixture.initialAddress);
			assert.equal(await app.auth.revokeAllTokens(peer.user), 1);
			assert.equal(await app.auth.authenticateToken(peer.token), null);
			assert.equal(app.auth.user, null);
			assert.equal(app.auth.token, null);
		});

		for (const revoked of [owner, peer]) {
			assert.equal(await app.requestContext.run(() => app.auth.authenticateToken(revoked.token)), null);
		}
	} finally {
		await app.close();
	}
});
