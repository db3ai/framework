import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Apps } from './Apps';
import { AppRouteError } from './AppRouteError';
import { callAppRoute } from './callAppRoute';
import { AppRouteFile } from './AppRouteFile';
import { AppRouteNeedsApproval } from './AppRouteError';
import { sendFile } from '../storage/sendFile';
import { hideRequestBody } from '../logging/registerHttpExchangeMonitor';
import { appRouteLinkActor } from './appRouteLink';
import { answerResumableUpload, isResumableUploadRequest, UPLOAD_PART_TYPE } from './resumableUploadRequests';

/**
 * Mounts dynamic app routes behind mandatory host authorization; newly installed apps become
 * reachable immediately. Bodies sent as `application/octet-stream` are left unread for upload
 * routes, which stream them into media only after sign-in and the route's access check. Upload
 * routes also take files in resumable parts (tus 1.0; see `resumableUploadRequests`).
 */
export function registerAppRoutes(server: FastifyInstance, apps: Apps<any>, authorize: (request: FastifyRequest, appId: string) => Promise<{ id: string }>): void {
	server.register(async scoped => {
		scoped.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, uploadBody(payload as Readable)));
		scoped.addContentTypeParser(UPLOAD_PART_TYPE, (_request, payload, done) => done(null, uploadBody(payload as Readable)));
		for (const url of ['/api/apps/:appId', '/api/apps/:appId/*']) routes(scoped, url, apps, authorize);
	});
}

/**
 * Keeps a rejected upload from destroying the HTTP socket before the error can be sent.
 * The route reads on demand. If it stops early, drain the remaining bytes without buffering.
 */
function uploadBody(payload: Readable): Readable {
	const body = Readable.from(payload.iterator({ destroyOnReturn: false }), { objectMode: false });
	body.once('close', () => {
		if (!payload.destroyed && !payload.readableEnded) payload.resume();
	});
	return body;
}

/** One mount of the app router. */
function routes(server: FastifyInstance, url: string, apps: Apps<any>, authorize: (request: FastifyRequest, appId: string) => Promise<{ id: string }>): void {
	server.route({
		method: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'], url, exposeHeadRoute: false,
		/** Drains in-flight requests before lifecycle changes and passes only a verified actor to app code. */
		handler: async (request, reply) => {
			try {
				return await apps.run(async () => {
					const { appId, '*': suffix = '' } = request.params as Record<string, string>;
					const service = apps.get(appId);
					if (service === undefined) return reply.code(404).send({ message: 'App is unavailable.' });
					if (isResumableUploadRequest(request) && await answerResumableUpload(request, reply, apps, appId, suffix, authorize, matchPath)) return reply;
					const candidates = apps.routes().filter(item => item.appId === appId && item.route.method === (request.method === 'HEAD' ? 'GET' : request.method)).sort((a, b) => (a.route.path.match(/:/g)?.length ?? 0) - (b.route.path.match(/:/g)?.length ?? 0));
					for (const { route } of candidates) {
						const params = matchPath(route.path, `/${suffix}`);
						if (!params) continue;
						if (route.secretInput) hideRequestBody(request);
						// A download route can also be fetched with a short-lived signed link (see appRouteLink).
						const link = (request.query as Record<string, unknown>).link;
						const linked = route.download && typeof link === 'string' ? appRouteLinkActor(link, appId, `/${suffix}`) : null;
						const actor = linked ? { id: linked, via: 'link' } : await authorize(request, appId);
						if (!actor?.id) throw new AppRouteError(401, 'Please sign in.');
						if (!await apps.plugins.allows(appId, params)) return reply.code(404).send({ message: 'App is unavailable.' });
						const call = { appId, route, actor, params, query: request.query as Record<string, unknown>, ...route.upload || route.download ? {} : { body: request.body } };
						try { await apps.checkRoute(call); }
						catch (error) {
							// A call that needs a person waits as an approval instead of failing.
							if (!(error instanceof AppRouteNeedsApproval)) throw error;
							const approval = await apps.approvals.request(call, error);
							return reply.code(202).send({ message: `${error.message} It is waiting for a person to approve it.`, code: error.code, approval });
						}
						const result = await callAppRoute(route, { service, actor, body: request.body, params, query: request.query as Record<string, unknown> }, fileName(request));
						if (result instanceof AppRouteFile) return sendFile(reply, request.headers.range, { size: result.size, headers: result.headers(), open: result.open });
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
