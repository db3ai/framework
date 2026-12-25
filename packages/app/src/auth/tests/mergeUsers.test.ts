import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthMergeError, AuthProvider, AuthProviderLinkedError, AuthToken, PasswordLoginAttempt, PasswordResetToken, AuthTwoFactor, TwoFactorRequiredError, UserIdentity, totpCode, totpStep, type MergeUsersOptions } from '@db3.ai/app/auth';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Security } from '@db3.ai/app/security';
import { App } from '@db3.ai/app/server';

const password = 'merge-test-password-123';
const contract = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/account-merge-v1.json', import.meta.url), 'utf8'));
let database: GeneratedTestDatabase;
let application: App;
let accountNumber = 0;

/** A provider that verifies any subject, standing in for a real Google credential. */
const google = { provider: 'google', async verify(input: { subject: string; email: string }) { return { provider: 'google', providerUserId: input.subject, email: input.email, name: 'Merge test' }; } };

/** Simulates upstream identity verification and leaves persistence to the auth service. */
function externalDriver(provider: string) {
	return {
		provider,
		/** Converts the fixture's verified external response into auth profile fields. */
		async verify(input: { subject: string; email: string }) {
			return { provider, providerUserId: input.subject, email: input.email, name: 'External account' };
		},
	};
}

/** Creates an independent password account with one session. */
async function account() {
	return application.auth.registerWithPassword({ name: 'Merge test', email: `merge-${++accountNumber}@example.test`, password });
}

describe('merging two accounts one person controls', () => {
	beforeAll(async () => {
		database = await createGeneratedTestDatabase('auth_merge');
		application = new App({ db: database.db, config: { security: { key: Security.generateKey() } }, auth: { providers: {
			password: true,
			google,
			[contract.transferProvider]: externalDriver(contract.transferProvider),
			[contract.conflictingProvider]: externalDriver(contract.conflictingProvider),
		} } });
		await application.db.install(UserIdentity, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor);
	});

	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); }
	});

	it('names the account that already holds a provider identity', async () => {
		const holder = await account();
		const current = await account();
		await application.auth.linkProvider(holder.user, 'google', { subject: 'g-1', email: holder.user.email });
		const error = await application.auth.linkProvider(current.user, 'google', { subject: 'g-1', email: holder.user.email }).catch(caught => caught);
		expect(error).toBeInstanceOf(AuthProviderLinkedError);
		expect(error).toMatchObject({ provider: 'google', providerUserId: 'g-1', userId: String(holder.user.id) });
	});

	it('moves the sign-in and app data, keeps the surviving password and deletes the merged account', async () => {
		const other = await account();
		const current = await account();
		await application.auth.linkProvider(other.user, 'google', { subject: 'g-2', email: other.user.email });
		await application.auth.createPasswordResetToken(other.user);
		let moved: string[] = [];
		await application.auth.mergeUsers(String(other.user.id), current.user, { moveData: async (_transaction, from, into) => { moved = [from, into]; } });
		expect(moved).toEqual([String(other.user.id), String(current.user.id)]);
		expect((await application.auth.providersFor(current.user)).map(row => row.provider).sort()).toEqual(['google', 'password']);
		expect((await application.auth.issueTokenForProvider('google', { subject: 'g-2', email: other.user.email }))?.user.id).toBe(current.user.id);
		expect(await application.auth.issueTokenForProvider('password', { email: current.user.email, password })).not.toBeNull();
		expect(await application.auth.issueTokenForProvider('password', { email: other.user.email, password })).toBeNull();
		expect(await application.requestContext.run(() => application.auth.authenticateToken(other.token))).toBeNull();
		expect(await UserIdentity.query(application.db.knex).where('id', other.user.id).first()).toBeNull();
	});

	it('changes nothing when the app data move fails', async () => {
		const other = await account();
		const current = await account();
		await application.auth.linkProvider(other.user, 'google', { subject: 'g-3', email: other.user.email });
		await expect(application.auth.mergeUsers(String(other.user.id), current.user, { moveData: async () => { throw new Error('app move failed'); } })).rejects.toThrow('app move failed');
		expect((await application.auth.providersFor(other.user)).map(row => row.provider).sort()).toEqual(['google', 'password']);
		expect(await application.requestContext.run(() => application.auth.authenticateToken(other.token))).not.toBeNull();
	});

	it('matches the shared transactional account merge contract', async () => {
		expect(contract.version).toBe(1);
		const auth = application.auth;
		const knex = database.db;
		const source = await auth.registerWithPassword(contract.source);
		const destination = await auth.registerWithPassword(contract.destination);
		const extra = await auth.registerWithPassword(contract.extra);
		const fromId = String(source.user.id);
		const intoId = String(destination.user.id);
		const proof = { subject: contract.transferSubject, email: source.user.email };
		await auth.linkProvider(source.user, contract.transferProvider, proof);
		await auth.linkProvider(source.user, contract.conflictingProvider, { subject: contract.conflictingSubject, email: source.user.email });
		await auth.linkProvider(destination.user, contract.conflictingProvider, { subject: contract.destinationSubject, email: destination.user.email });
		await expect(auth.linkProvider(destination.user, contract.conflictingProvider, { subject: contract.conflictingSubject, email: source.user.email }))
			.rejects.toMatchObject({ name: AuthProviderLinkedError.name, userId: fromId, providerUserId: contract.conflictingSubject });
		const secondary = await auth.issueTokenForProvider(contract.transferProvider, proof);
		expect(secondary?.user.id).toBe(fromId);
		const reset = await auth.createPasswordResetToken(source.user);
		const setup = await auth.startTwoFactor(source.user, { issuer: 'db3 merge' });
		const codes = await auth.confirmTwoFactor(source.user, totpCode(setup.secret, totpStep()));
		await knex.schema.createTable('merge_notes', table => {
			table.string('id', 64).primary();
			table.specificType('owner_id', 'char(26)').notNullable().references('users.id').onDelete('CASCADE');
		});
		await knex.schema.createTable('merge_attachments', table => {
			table.string('note_id', 64).primary().references('merge_notes.id').onDelete('CASCADE');
			table.text('content').notNullable();
		});
		await knex('merge_notes').insert({ id: contract.noteId, owner_id: fromId });
		await knex('merge_attachments').insert({ note_id: contract.noteId, content: contract.attachment });

		/** Transfers note ownership while preserving the linked file identifiers. */
		const moveData: NonNullable<MergeUsersOptions['moveData']> = async (transaction, from, into) => {
			await transaction('merge_notes').where('owner_id', from).update({ owner_id: into });
		};
		/** Reads the file through its current note owner's data scope. */
		const attachment = (owner: string) => knex('merge_attachments')
			.join('merge_notes', 'merge_notes.id', 'merge_attachments.note_id')
			.where({ 'merge_notes.id': contract.noteId, 'merge_notes.owner_id': owner }).first('content');
		/** Binds a merge attempt to both supplied session proofs. */
		const sessions = (sourceToken: string, destinationToken = destination.token) => ({
			sourceToken, destinationToken, maxAgeMs: contract.maxAgeMs,
		});

		await expect(auth.mergeUsers(fromId, destination.user, { moveData, sessions: sessions(extra.token) }))
			.rejects.toMatchObject({ name: AuthMergeError.name, reason: 'sessions' });
		await knex('auth_tokens').where('user_id', fromId).update({ created_at: new Date(Date.now() - 60 * 60_000) });
		await expect(auth.mergeUsers(fromId, destination.user, { moveData, sessions: sessions(source.token) }))
			.rejects.toMatchObject({ name: AuthMergeError.name, reason: 'sessions' });
		const challenge = await auth.issueTokenForProvider(contract.transferProvider, proof).catch(error => error);
		expect(challenge).toBeInstanceOf(TwoFactorRequiredError);
		await expect(auth.mergeUsers(fromId, destination.user, { moveData, sessions: sessions(challenge.challenge) }))
			.rejects.toMatchObject({ name: AuthMergeError.name, reason: 'sessions' });
		const fresh = await auth.completeTwoFactor(challenge.challenge, codes[0]!);
		expect(fresh.user.id).toBe(fromId);
		const pending = await auth.issueTokenForPassword({ email: source.user.email!, password: contract.source.password }).catch(error => error);
		expect(pending).toBeInstanceOf(TwoFactorRequiredError);

		await expect(auth.mergeUsers(fromId, destination.user, {
			sessions: sessions(fresh.token),
			/** Fails after moving rows to prove that the shared transaction rolls them back. */
			moveData: async (transaction, from, into) => {
				await moveData(transaction, from, into);
				throw new Error('the note could not move');
			},
		})).rejects.toThrow('the note could not move');
		expect(await attachment(fromId)).toEqual({ content: contract.attachment });
		expect(await application.requestContext.run(() => auth.authenticateToken(source.token))).not.toBeNull();

		let reserved!: () => void;
		let resume!: () => void;
		const inProgress = new Promise<void>(resolve => { reserved = resolve; });
		const otherReady = new Promise<void>(resolve => { resume = resolve; });
		const merging = auth.mergeUsers(fromId, destination.user, {
			sessions: sessions(fresh.token),
			/** Starts the competing request while the winning merge holds both account rows. */
			moveData: async (transaction, from, into) => {
				reserved();
				await otherReady;
				await moveData(transaction, from, into);
			},
		});
		const [winner, loser] = await Promise.allSettled([merging, (async () => {
			await Promise.race([inProgress, merging]);
			resume();
			await auth.mergeUsers(fromId, extra.user, { moveData, sessions: sessions(fresh.token, extra.token) });
		})()]);
		expect(winner).toEqual({ status: 'fulfilled', value: undefined });
		expect(loser).toMatchObject({ status: 'rejected', reason: { reason: 'accounts' } });
		expect(await attachment(intoId)).toEqual({ content: contract.attachment });
		expect(await attachment(fromId)).toBeUndefined();
		for (const token of [source.token, secondary!.token, fresh.token]) {
			expect(await application.requestContext.run(() => auth.authenticateToken(token))).toBeNull();
		}
		const kept = await application.requestContext.run(() => auth.authenticateToken(destination.token));
		expect(kept).toMatchObject({ id: intoId, email: contract.destination.email, name: contract.destination.name });
		expect(await auth.issueTokenForProvider('password', { email: contract.destination.email, password: contract.destination.password })).not.toBeNull();
		expect(await auth.issueTokenForProvider('password', { email: contract.source.email, password: contract.source.password })).toBeNull();
		expect(await auth.resetPassword({ token: reset.token, password: contract.source.password })).toBeNull();
		await expect(auth.completeTwoFactor(pending.challenge, codes[1]!)).rejects.toThrow('expired');
		expect((await auth.issueTokenForProvider(contract.transferProvider, proof))?.user.id).toBe(intoId);
		const links = await knex('auth_providers').where('provider', contract.conflictingProvider).pluck('provider_user_id');
		expect(links).toEqual([contract.destinationSubject]);
	});
});
