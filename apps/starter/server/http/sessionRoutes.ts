import type { App } from '@db3.ai/app';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors';
import { requireUser, sessionCookie, sessionCookieOptions } from './session';

const sessionsPath = '/api/account/sessions';

/** Mounts the account's active devices and their same-origin revocation actions. */
export function registerSessionRoutes(server: FastifyInstance, application: App, origin: string): void {
	server.get(sessionsPath, async (request, reply) => {
		const user = await requireUser(application, request);
		const current = application.auth.token?.id;
		const sessions = await application.auth.tokensFor(user);
		reply.header('Cache-Control', 'private, no-store');
		return { sessions: sessions.map(session => ({ ...session.toSessionData(), current: session.id === current })) };
	});
	server.post<{ Params: { id: string } }>(`${sessionsPath}/:id/revoke`, async request => {
		const user = await requireUser(application, request);
		const { id } = request.params;
		if (id === application.auth.token?.id) throw new HttpError(400, 'Use sign out to end this session.');
		if (!await application.auth.revokeToken(user, id)) throw new HttpError(404, 'Session not found.');
		return { ok: true };
	});
	server.post(`${sessionsPath}/revoke-all`, async (request, reply) => {
		const user = await requireUser(application, request);
		const revoked = await application.auth.revokeAllTokens(user);
		reply.clearCookie(sessionCookie, sessionCookieOptions(origin));
		return { revoked };
	});
}
