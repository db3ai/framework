import type { App } from '@db3.ai/app';
import { TwoFactorCodeError, TwoFactorEnabledError, TwoFactorLimitedError, TwoFactorRequiredError, TwoFactorUnavailableError } from '@db3.ai/app/auth';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors';
import { browserSessionOptions, requireUser, setSession } from './session';

const settings = '/api/account/two-factor';
const code = { type: 'string', minLength: 6, maxLength: 20 };
const codeBody = { type: 'object', required: ['code'], additionalProperties: false, properties: { code } };
const challengeBody = {
	type: 'object', required: ['challenge', 'code'], additionalProperties: false,
	properties: { code, challenge: { type: 'string', minLength: 20, maxLength: 1000 } },
};

/** Mounts Notes' account-scoped authenticator settings and pending sign-in boundary. */
export function registerTwoFactorRoutes(server: FastifyInstance, application: App, origin: string): void {
	server.get(settings, async request => application.auth.twoFactorStatus(await requireUser(application, request)));
	server.post(`${settings}/start`, async request => {
		const user = await requireUser(application, request);
		const issued = application.auth.token?.createdAt?.getTime();
		const age = issued === undefined ? Infinity : Date.now() - issued;
		if (!(age >= 0 && age <= 15 * 60_000)) throw new HttpError(401, 'Sign in again to set up two-factor sign-in.');
		return factorResult(() => application.auth.startTwoFactor(user, { issuer: 'db3 Notes' }), 400);
	});
	server.post<{ Body: { code: string } }>(`${settings}/confirm`, { schema: { body: codeBody } }, async request => {
		const user = await requireUser(application, request);
		return { recoveryCodes: await factorResult(() => application.auth.confirmTwoFactor(user, request.body.code), 400) };
	});
	server.post<{ Body: { code: string } }>(`${settings}/recovery-codes`, { schema: { body: codeBody } }, async request => {
		const user = await requireUser(application, request);
		return { recoveryCodes: await factorResult(() => application.auth.regenerateRecoveryCodes(user, request.body.code), 400) };
	});
	server.post<{ Body: { code: string } }>(`${settings}/disable`, { schema: { body: codeBody } }, async request => {
		const user = await requireUser(application, request);
		await factorResult(() => application.auth.disableTwoFactor(user, request.body.code), 400);
		return { ok: true };
	});
	server.post<{ Body: { challenge: string; code: string } }>('/api/login/two-factor', { schema: { body: challengeBody } }, async (request, reply) => {
		const issued = await factorResult(() => application.auth.completeTwoFactor(request.body.challenge, request.body.code, browserSessionOptions(request)), 401);
		setSession(reply, issued.token, origin);
		return { ok: true };
	});
}

/** Returns the existing Cloud challenge response without creating a cookie or leaking provider details. */
export function factorSignInError(error: unknown): { twoFactor: string } {
	if (error instanceof TwoFactorRequiredError) return { twoFactor: error.challenge };
	if (error instanceof TwoFactorUnavailableError || error instanceof TwoFactorCodeError) throw factorError(error, 401);
	throw error;
}

/** Runs a settings or sign-in action with the appropriate public code error status. */
async function factorResult<T>(action: () => Promise<T>, codeStatus: number): Promise<T> {
	try { return await action(); }
	catch (error) { throw factorError(error, codeStatus); }
}

/** Translates the reusable factor service's safe error types for the Notes HTTP boundary. */
function factorError(error: unknown, codeStatus: number): unknown {
	if (error instanceof TwoFactorLimitedError) return new HttpError(429, error.message);
	if (error instanceof TwoFactorUnavailableError) return new HttpError(503, error.message);
	if (error instanceof TwoFactorEnabledError) return new HttpError(409, error.message);
	if (error instanceof TwoFactorCodeError) return new HttpError(codeStatus, error.message);
	return error;
}
