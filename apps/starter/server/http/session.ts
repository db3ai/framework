import type { App } from '@db3.ai/app';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from './errors';

/** Cookie name is host-only; no domain-wide sharing between unrelated applications. */
export const sessionCookie = 'db3_session';
const sessionLifetimeSeconds = 60 * 60 * 24 * 7;

/** Uses the configured browser transport for both issuing and clearing sessions. */
export function sessionCookieOptions(origin: string) {
	return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: origin.startsWith('https://') };
}

/** Sets the opaque session token in a host-only, HttpOnly cookie. */
export function setSession(reply: FastifyReply, token: string, origin: string) {
	reply.setCookie(sessionCookie, token, { ...sessionCookieOptions(origin), maxAge: sessionLifetimeSeconds });
}

/** Supplies the session lifetime and display metadata from the configured HTTP transport. */
export function browserSessionOptions(request: FastifyRequest) {
	return {
		expiresInMs: sessionLifetimeSeconds * 1000,
		ipAddress: request.ip,
		userAgent: request.headers['user-agent'],
	};
}

/** Resolves the viewer of a browser request from its current, live session. */
export async function sessionUser(application: App, request: FastifyRequest) {
	const token = request.cookies[sessionCookie];
	return token ? application.auth.authenticateToken(token, { ipAddress: request.ip }) : null;
}

/** Authenticates the current cookie or rejects before any private record lookup. */
export async function requireUser(application: App, request: FastifyRequest) {
	const user = await sessionUser(application, request);
	if (!user) throw new HttpError(401, 'Please sign in.');
	return user;
}
