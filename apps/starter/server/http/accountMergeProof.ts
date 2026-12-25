import type { App } from '@db3.ai/app';
import { AuthProviderNotConfiguredError, TwoFactorCodeError, TwoFactorLimitedError, TwoFactorRequiredError, type IssuedAuthToken, type UserIdentity } from '@db3.ai/app/auth';
import type { Security } from '@db3.ai/app/security';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from './errors';
import { requireUser, sessionCookie, sessionCookieOptions } from './session';

const path = '/api/account/merge';
const proofCookie = 'db3_notes_merge';
const ttlMs = 5 * 60_000;
/** Maximum accepted age of the destination and source sessions at commit. */
export const recentMergeAgeMs = 15 * 60_000;
const sourceOptions = { expiresInMs: ttlMs, name: 'Notes account merge' };
const credentialsError = 'Sign in to an existing source account.';

/** Distinct purposes for the Google request, the MFA continuation and the confirmed source. */
type Purpose = 'google' | 'factor' | 'source';
type SourceInput = { email: string; password: string } | { credential: string; nonce: string } | { challenge: string; code: string };
type CookieOptions = ReturnType<typeof sessionCookieOptions>;

const email = { type: 'string', format: 'email', maxLength: 255 };
const password = { type: 'string', minLength: 12, maxLength: 128 };
const credential = { type: 'string', minLength: 1, maxLength: 16_384 };
const sealField = { type: 'string', minLength: 20, maxLength: 2000 };
const code = { type: 'string', minLength: 6, maxLength: 20 };

/** Registers source verification without replacing the browser's ordinary session. */
export function registerMergeProof(server: FastifyInstance, app: App, origin: string, googleEnabled: boolean): void {
	const cookie = { ...sessionCookieOptions(origin), path, sameSite: 'strict' as const };
	server.get(path, async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		const destination = await requireMergeDestination(app, request);
		const security = mergeSecurity(app);
		return { destination: summary(destination), googleNonce: googleEnabled ? seal(security, request.cookies[sessionCookie]!, 'google', '') : null };
	});
	server.post<{ Body: SourceInput }>(path + '/source', {
		bodyLimit: 32 * 1024,
		config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
		schema: { body: { oneOf: [
			{ type: 'object', additionalProperties: false, required: ['email', 'password'], properties: { email, password } },
			{ type: 'object', additionalProperties: false, required: ['credential', 'nonce'], properties: { credential, nonce: sealField } },
			{ type: 'object', additionalProperties: false, required: ['challenge', 'code'], properties: { challenge: sealField, code } },
		] } },
	}, async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		const destination = await requireMergeDestination(app, request);
		const token = request.cookies[sessionCookie]!;
		const security = mergeSecurity(app);
		let issued: IssuedAuthToken<UserIdentity> | null;
		try {
			issued = await app.requestContext.run(() => issueSource(app, security, token, request.body, googleEnabled));
		} catch (error) {
			if (error instanceof TwoFactorRequiredError) return { twoFactor: seal(security, token, 'factor', error.challenge) };
			if (error instanceof TwoFactorLimitedError) throw new HttpError(429, error.message);
			if (error instanceof TwoFactorCodeError) throw new HttpError(401, error.message);
			if (error instanceof AuthProviderNotConfiguredError) throw new HttpError(401, credentialsError);
			throw error;
		}
		if (!issued) throw new HttpError(401, credentialsError);
		if (issued.user.id === destination.id) {
			await app.auth.revokeToken(issued.user, issued.sessionId);
			throw new HttpError(400, 'Choose two different accounts.');
		}
		try {
			const proof = seal(security, token, 'source', issued.token);
			await releaseStagedSource(app, request);
			reply.setCookie(proofCookie, proof, { ...cookie, maxAge: ttlMs / 1000 });
		} catch (error) {
			await app.auth.revokeToken(issued.user, issued.sessionId).catch(() => {});
			throw error;
		}
		return { source: summary(issued.user) };
	});
	server.delete(path, async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		await releaseStagedSource(app, request);
		clearMergeCookie(reply, cookie);
		return reply.code(204).send();
	});
}

/** Authorizes the account that will survive using the existing recent session policy. */
export async function requireMergeDestination(app: App, request: FastifyRequest): Promise<UserIdentity> {
	const user = await requireUser(app, request);
	const age = Date.now() - (app.auth.token?.createdAt?.getTime() ?? 0);
	if (!(age >= 0 && age <= recentMergeAgeMs)) throw new HttpError(401, 'Sign in to both accounts again before merging.');
	return user;
}

/** Opens an opaque browser receipt only for the exact session that staged it. */
export function readStagedSource(app: App, request: FastifyRequest): string | undefined {
	const destination = request.cookies[sessionCookie];
	const proof = request.cookies[proofCookie];
	if (!destination || !proof) return;
	return openProof(mergeSecurity(app), destination, 'source', proof);
}

/** Removes the browser's scoped proof after commit or cancellation. */
export function clearMergeCookie(reply: FastifyReply, options: Pick<CookieOptions, 'secure'>): void {
	reply.clearCookie(proofCookie, { secure: options.secure, path, httpOnly: true, sameSite: 'strict' });
}

/** Resolves the installed encryption service without disclosing configuration details. */
function mergeSecurity(app: App): Security {
	try { return app.security; } catch { throw new HttpError(503, 'Browser account merging is unavailable.'); }
}

/** Validates either verified first-factor input or a bound authenticator continuation. */
async function issueSource(app: App, security: Security, token: string, input: SourceInput, googleEnabled: boolean) {
	if ('code' in input) {
		const challenge = openProof(security, token, 'factor', input.challenge);
		if (!challenge) throw new HttpError(401, 'This verification has expired. Start again.');
		return app.auth.completeTwoFactor(challenge, input.code, sourceOptions);
	}
	if ('credential' in input) {
		if (!googleEnabled || openProof(security, token, 'google', input.nonce) !== '') throw new HttpError(401, credentialsError);
		return app.auth.issueTokenForLinkedProvider('google', { credential: input.credential, expectedNonce: input.nonce }, sourceOptions);
	}
	return app.auth.issueTokenForPassword({ email: input.email.trim().toLowerCase(), password: input.password }, sourceOptions);
}

/** Revokes a previously staged bearer when replacing or cancelling verification. */
async function releaseStagedSource(app: App, request: FastifyRequest): Promise<void> {
	const token = readStagedSource(app, request);
	if (!token) return;
	await app.requestContext.run(async () => {
		if (await app.auth.authenticateToken(token)) await app.auth.revokeCurrentToken();
	});
}

/** Uses the installed cipher with the destination cookie as authenticated context. */
function seal(security: Security, destination: string, purpose: Purpose, value: string): string {
	return security.encryptJson({ value, expiresAt: Date.now() + ttlMs }, { additionalAuthenticatedData: `db3.notes.merge.v1:${purpose}:${destination}` });
}

/** Rejects malformed, expired, repurposed or differently bound receipts. */
function openProof(security: Security, destination: string, purpose: Purpose, value: string): string | undefined {
	if (value.length > 2000) return;
	try {
		const proof = security.decryptJson<{ value: string; expiresAt: number }>(value, { additionalAuthenticatedData: `db3.notes.merge.v1:${purpose}:${destination}` });
		if (typeof proof.value === 'string' && Number.isSafeInteger(proof.expiresAt) && proof.expiresAt > Date.now()) return proof.value;
	} catch { /* The envelope can be supplied by an untrusted client. */ }
}

/** Projects identities only after their normal sign-in, including any MFA, succeeds. */
function summary(user: UserIdentity) {
	return { id: user.id, name: user.name, email: user.email };
}
