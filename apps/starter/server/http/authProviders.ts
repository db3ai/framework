import type { App } from '@db3.ai/app';
import { AuthIdentityExistsError, AuthLastProviderError, AuthProviderNotConfiguredError, type AuthProvider } from '@db3.ai/app/auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from './errors';
import { browserSessionOptions, requireUser, sessionCookie, sessionCookieOptions, setSession } from './session';
import { factorSignInError } from './twoFactor';

const route = '/api/auth/providers';
const loginRoute = '/api/auth/sign-in/:provider';
const sessionAge = 15 * 60_000;
const providerName = /^[a-z][a-z0-9_-]{0,63}$/;
const providerId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const providerLimit = { bodyLimit: 32 * 1024, config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } };

/** Mounts Notes account settings and sign-in over the framework's verified provider registry. */
export function registerProviderRoutes(server: FastifyInstance, application: App, origin: string, renewSession = false): void {
	server.get(route, async request => {
		const user = await requireUser(application, request);
		const providers = (await application.auth.providersFor(user)).map(summary);
		return { providers: providers.sort((left, right) => left.provider.localeCompare(right.provider)),
			...(renewSession ? { passwordChangeRenewsSession: true } : {}),
		};
	});
	server.post('/api/account/password', providerLimit, async (request, reply) => {
		const user = await requireUser(application, request);
		const { currentPassword, password } = readPasswordChange(request.body);
		try {
			if (renewSession) {
				const sessionId = String(application.auth.token?.id ?? '');
				const issued = await application.auth.changePasswordAndCreateToken(user, sessionId, currentPassword, password, browserSessionOptions(request));
				if (!issued) throw new HttpError(401, 'Current password is incorrect.');
				setSession(reply, issued.token, origin);
				return { ok: true, sessionRenewed: true };
			}
			if (!await application.auth.changePasswordProvider(user, currentPassword, password)) {
				throw new HttpError(401, 'Current password is incorrect.');
			}
		} catch (error) {
			throw providerError(error);
		}
		reply.clearCookie(sessionCookie, sessionCookieOptions(origin));
		return { ok: true };
	});
	server.post<{ Params: { provider: string } }>(`${route}/:provider`, providerLimit, async request => {
		const user = await requireRecentUser(application, request);
		const name = request.params.provider;
		if (!providerName.test(name)) throw providerMissing();
		try {
			const provider = name === 'password'
				? await application.auth.addPasswordProvider(user, field(request.body, 'password', 12, 128))
				: await application.auth.linkProvider(user, name, { credential: field(request.body, 'credential', 1, 16_384) });
			if (!provider) throw badCredential();
			return { status: 'linked', provider: summary(provider) };
		} catch (error) {
			throw providerError(error);
		}
	});
	server.delete<{ Params: { id: string } }>(`${route}/:id`, async request => {
		const user = await requireRecentUser(application, request);
		const id = request.params.id;
		if (!providerId.test(id) && !providerName.test(id)) throw providerMissing();
		try {
			if (!await application.auth.unlinkProvider(user, id)) throw providerMissing();
			return { status: 'unlinked', id };
		} catch (error) {
			throw providerError(error);
		}
	});
	server.post<{ Params: { provider: string } }>(loginRoute, providerLimit, async (request, reply) => {
		const name = request.params.provider;
		if (!providerName.test(name) || name === 'password') throw providerMissing();
		const credential = field(request.body, 'credential', 1, 16_384);
		try {
			const issued = await application.auth.issueTokenForProvider(name, { credential }, browserSessionOptions(request));
			if (!issued) throw badCredential();
			setSession(reply, issued.token, origin);
			return { ok: true };
		} catch (error) {
			return factorSignInError(providerError(error));
		}
	});
}

/** Accepts exactly the current proof and bounded replacement for the signed-in user. */
function readPasswordChange(body: unknown): { currentPassword: string; password: string } {
	const input = body && typeof body === 'object' ? body as Record<string, unknown> : {};
	const { currentPassword, password } = input;
	if (Object.keys(input).length !== 2 || typeof currentPassword !== 'string' || !currentPassword.length ||
		currentPassword.length > 200 || typeof password !== 'string' || password.length < 12 || password.length > 128) {
		throw new HttpError(400, 'Check the supplied fields and their length limits.');
	}
	return { currentPassword, password };
}

/** Requires a recently issued cookie session for settings mutations. */
async function requireRecentUser(application: App, request: FastifyRequest) {
	const user = await requireUser(application, request);
	const issued = application.auth.token?.createdAt?.getTime();
	const age = issued === undefined ? Infinity : Date.now() - issued;
	if (!(age >= 0 && age <= sessionAge)) throw new HttpError(401, 'Sign in again to manage sign-in providers.');
	return user;
}

/** Validates a single submitted provider credential or new password. */
function field(body: unknown, key: 'password' | 'credential', minimum: number, maximum: number): string {
	const value = body && typeof body === 'object' && Object.keys(body).length === 1 ? (body as Record<string, unknown>)[key] : undefined;
	const length = typeof value === 'string' ? (key === 'password' ? value.length : Buffer.byteLength(value)) : 0;
	if (typeof value !== 'string' || length < minimum || length > maximum || (key === 'credential' && !value.trim())) {
		throw new HttpError(400, 'Check the supplied fields and their length limits.');
	}
	return value;
}

/** Projects shared settings fields while excluding the provider subject and proof. */
function summary(provider: AuthProvider) {
	const { id, provider: name, label, email, avatarUrl } = provider.toSummary();
	return { id, provider: name, label, email, avatarUrl };
}

/** Reports a missing route provider or a link outside the authenticated account. */
function providerMissing(): HttpError { return new HttpError(404, 'Sign-in provider not found.'); }

/** Uses the same refusal for all unverified provider proof. */
function badCredential(): HttpError { return new HttpError(401, 'The provider credential was not accepted.'); }

/** Maps framework conflicts without revealing provider subjects or account IDs. */
function providerError(error: unknown): unknown {
	if (error instanceof AuthProviderNotConfiguredError) return providerMissing();
	if (error instanceof AuthLastProviderError) return new HttpError(409, 'Add another sign-in method before removing this one.');
	if (error instanceof AuthIdentityExistsError) return new HttpError(409, 'That sign-in provider could not be connected.');
	return error;
}
