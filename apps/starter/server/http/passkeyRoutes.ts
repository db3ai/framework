import type { App } from '@db3.ai/app';
import { PasskeyError, type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@db3.ai/app/auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from './errors';
import { browserSessionOptions, requireUser, setSession } from './session';

export const passkeySettingsPath = '/api/account/passkeys';
export const passkeySignInPath = '/api/login/passkey';
const recentSessionMs = 15 * 60_000;
const challengeLimit = { rateLimit: { max: 20, timeWindow: '15 minutes' } };
const answerLimit = { rateLimit: { max: 10, timeWindow: '15 minutes' } };
const answerBody = {
	type: 'object', additionalProperties: false, required: ['state', 'response'],
	properties: { state: { type: 'string', minLength: 20, maxLength: 2000 }, response: { type: 'object' } },
};
const passkeyId = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' };
const managementParams = { type: 'object', required: ['id'], properties: { id: passkeyId } };

/** Mounts account-owned passkeys and email-free sign-in on the ordinary Notes session boundary. */
export function registerPasskeyRoutes(server: FastifyInstance, application: App, origin: string): void {
	const { auth } = application;
	if (!auth.passkeys.enabled) return;
	server.get(passkeySettingsPath, async request => ({
		passkeys: await auth.passkeys.list(await requireUser(application, request)),
	}));
	server.post(`${passkeySettingsPath}/options`, { config: challengeLimit }, async request => {
		const user = await requireRecentUser(application, request);
		return passkeyResult(() => auth.passkeys.registrationOptions(user), 400);
	});
	server.post<{ Body: { state: string; response: RegistrationResponseJSON } }>(
		passkeySettingsPath, { config: answerLimit, schema: { body: answerBody } }, async request => {
			const user = await requireRecentUser(application, request);
			return { passkey: await passkeyResult(() => auth.passkeys.register(user, request.body), 400) };
		},
	);
	server.post<{ Params: { id: string }; Body: { name: string } }>(
		`${passkeySettingsPath}/:id/rename`, {
			schema: { params: managementParams, body: {
				type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 120 } },
			} },
		}, async request => {
			const user = await requireUser(application, request);
			const renamed = await passkeyResult(() => auth.passkeys.rename(user, request.params.id, request.body.name), 400);
			if (!renamed) throw new HttpError(404, 'Passkey not found.');
			return { ok: true };
		},
	);
	server.post<{ Params: { id: string } }>(`${passkeySettingsPath}/:id/remove`, { schema: { params: managementParams } }, async request => {
		const user = await requireUser(application, request);
		if (!await auth.passkeys.remove(user, request.params.id)) throw new HttpError(404, 'Passkey not found.');
		return { ok: true };
	});
	server.post(`${passkeySignInPath}/options`, { config: challengeLimit }, async () => passkeyResult(() => auth.passkeys.signInOptions(), 400));
	server.post<{ Body: { state: string; response: AuthenticationResponseJSON } }>(
		passkeySignInPath, { config: answerLimit, schema: { body: answerBody } }, async (request, reply) => {
			const issued = await passkeyResult(() => auth.issueTokenForPasskey(request.body, browserSessionOptions(request)), 401);
			setSession(reply, issued.token, origin);
			return { ok: true };
		},
	);
}

/** Requires a recent session at both steps that can add an account sign-in method. */
async function requireRecentUser(application: App, request: FastifyRequest) {
	const user = await requireUser(application, request);
	const age = Date.now() - (application.auth.token?.createdAt?.getTime() ?? Number.NEGATIVE_INFINITY);
	if (!(age >= 0 && age <= recentSessionMs)) throw new HttpError(401, 'Sign in again to add a passkey.');
	return user;
}

/** Translates the service's deliberate rejections into the route's public status. */
async function passkeyResult<T>(action: () => Promise<T>, status: number): Promise<T> {
	try {
		return await action();
	} catch (error) {
		if (error instanceof PasskeyError) throw new HttpError(status, error.message);
		throw error;
	}
}
