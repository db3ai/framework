import { createHmac, timingSafeEqual } from 'node:crypto';
import { app } from '../server/appContext';

/** How long a link works by default: 15 minutes. */
export const APP_ROUTE_LINK_LIFETIME_MS = 15 * 60 * 1000;

/** Longest a link can work: one hour. */
export const MAX_APP_ROUTE_LINK_LIFETIME_MS = 60 * 60 * 1000;

/** What a link signs: the app, the exact path, who it acts as and when it stops working. */
interface LinkClaims { a: string; p: string; u: string; e: number }

/**
 * A short-lived address for one file of a download route, for a program that cannot sign in,
 * such as a coding sandbox fetching an attached video or a provider reading a file by URL. The
 * link works only for that exact path and only until it expires. It acts as `actor`, so the
 * route's `library` check still runs: a person who loses access also stops their links working.
 *
 * Anyone holding the link can fetch the file until it expires, so hand it only to the program
 * that needs it, and never show it to a model or a person.
 *
 * @param input - The app, the route path with its values filled in (as after `/api/apps/{appId}`),
 * the person the link acts as and how long it works.
 * @returns The address, starting at `/api/apps/`; put the app's own origin in front.
 *
 * @example
 * const url = new URL(appRouteLink({ appId: 'studio', path: `/projects/${project}/files/${file}`, actor: userId }), origin);
 */
export function appRouteLink(input: { appId: string; path: string; actor: string; expiresInMs?: number }): string {
	const lifetime = Math.min(input.expiresInMs ?? APP_ROUTE_LINK_LIFETIME_MS, MAX_APP_ROUTE_LINK_LIFETIME_MS);
	const claims: LinkClaims = { a: input.appId, p: input.path, u: input.actor, e: Date.now() + lifetime };
	const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
	return `/api/apps/${input.appId}${input.path}?link=${payload}.${sign(payload)}`;
}

/**
 * Who a link acts as, when it is genuine, unexpired and made for this app and path.
 *
 * @param link - The `link` query value.
 * @param appId - App the request is for.
 * @param path - Path after `/api/apps/{appId}`.
 * @returns The actor's id, or null.
 */
export function appRouteLinkActor(link: string, appId: string, path: string): string | null {
	const [payload, signature] = link.split('.');
	if (!payload || !signature) return null;
	const expected = Buffer.from(sign(payload));
	const given = Buffer.from(signature);
	if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as LinkClaims;
		return claims.a === appId && claims.p === path && claims.e > Date.now() && typeof claims.u === 'string' ? claims.u : null;
	} catch { return null; }
}

/** The link's signature, with a key derived from the app key for this purpose only. */
function sign(payload: string): string {
	return createHmac('sha256', app().security.derive('app-route-link')).update(payload).digest('base64url');
}
