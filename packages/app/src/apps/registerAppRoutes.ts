import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Apps } from './Apps';
import { AppRouteError } from './AppRouteError';
import { callAppRoute } from './callAppRoute';
import { AppRouteFile } from './AppRouteFile';
import { hideRequestBody } from '../logging/registerHttpExchangeMonitor';

/**
 * Mounts dynamic app routes behind mandatory host authorization; newly installed apps become
 * reachable immediately. Bodies sent as `application/octet-stream` are left unread for upload
 * routes, which stream them into media only after sign-in and the route's access check.
 */
export function registerAppRoutes(server: FastifyInstance, apps: Apps<any>, authorize: (request: FastifyRequest, appId: string) => Promise<{ id: string }>): void {
	server.register(async scoped => {
		scoped.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
		for (const url of ['/api/apps/:appId', '/api/apps/:appId/*']) routes(scoped, url, apps, authorize);
	});
}

/** One mount of the app router. */
function routes(server: FastifyInstance, url: string, apps: Apps<any>, authorize: (request: FastifyRequest, appId: string) => Promise<{ id: string }>): void {
	server.route({
		method: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], url,
		/** Drains in-flight requests before lifecycle changes and passes only a verified actor to app code. */
		handler: async (request, reply) => {
			try {
				return await apps.run(async () => {
					const { appId, '*': suffix = '' } = request.params as Record<string, string>;
					const service = apps.get(appId);
					if (service === undefined) return reply.code(404).send({ message: 'App is unavailable.' });
					const candidates = apps.routes().filter(item => item.appId === appId && item.route.method === request.method).sort((a, b) => (a.route.path.match(/:/g)?.length ?? 0) - (b.route.path.match(/:/g)?.length ?? 0));
					for (const { route } of candidates) {
						const params = matchPath(route.path, `/${suffix}`);
						if (!params) continue;
						if (route.secretInput) hideRequestBody(request);
						const actor = await authorize(request, appId);
						if (!actor?.id) throw new AppRouteError(401, 'Please sign in.');
						if (!await apps.plugins.allows(appId, params)) return reply.code(404).send({ message: 'App is unavailable.' });
						const result = await callAppRoute(route, { service, actor, body: request.body, params, query: request.query as Record<string, unknown> }, fileName(request));
						if (result instanceof AppRouteFile) return reply.code(200).headers(result.headers()).send(result.stream);
						return reply.code(route.status ?? 200).send(result);
					}
					return reply.code(404).send({ message: 'App route not found.' });
				});
			} catch (error) {
				if (error instanceof AppRouteError) return reply.code(error.statusCode).send({ message: error.message, ...(error.code ? { code: error.code } : {}) });
				throw error;
			}
		},
	});
}

/** The URI-encoded name an upload is sent with. */
function fileName(request: FastifyRequest): string | undefined {
	const header = request.headers['x-file-name'];
	if (typeof header !== 'string' || !header) return;
	try { return decodeURIComponent(header); } catch { return; }
}

/** Matches validated route segments and captures named parameters without evaluating arbitrary regular expressions. */
function matchPath(pattern: string, path: string): Record<string, string> | undefined {
	const expected = pattern.split('/');
	const actual = path.split('/');
	if (expected.length !== actual.length) return;
	const params: Record<string, string> = Object.create(null);
	for (let index = 0; index < expected.length; index++) {
		if (expected[index].startsWith(':') && actual[index]) params[expected[index].slice(1)] = actual[index];
		else if (expected[index] !== actual[index]) return;
	}
	return params;
}
