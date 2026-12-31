import type { FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import type { Apps } from './Apps';
import type { AppRoute } from './contracts';
import { AppRouteError } from './AppRouteError';
import { callAppRoute, checkUploadName, routeUploadMaxBytes } from './callAppRoute';
import { app } from '../server/appContext';
import { MEDIA_UPLOAD_TYPES, mediaUploadTypeName, ResumableUploadConflict, type ResumableUpload } from '../media/upload';
import { MediaUploadError } from '../media/upload/MediaUploadError';

/** Protocol version the router speaks: tus 1.0.0, core plus creation and termination. */
export const TUS_VERSION = '1.0.0';

/** Content type of an upload's part. */
export const UPLOAD_PART_TYPE = 'application/offset+octet-stream';

/** The route, its parameters and the upload an address names. */
interface Target {
	appId: string;
	route: AppRoute<unknown>;
	params: Record<string, string>;
	upload?: string;
}

/**
 * Whether a request is part of a resumable upload: it sends `Tus-Resumable`, as every tus client
 * does, and is a `POST` that starts one on an upload route (with `Upload-Length`), or a `HEAD`,
 * `PATCH` or `DELETE` on an upload's address, which is the route's path followed by the upload's
 * id. The header keeps these apart from an app's own routes on the same paths.
 */
export function isResumableUploadRequest(request: FastifyRequest): boolean {
	if (request.headers['tus-resumable'] === undefined) return false;
	if (request.method === 'POST') return request.headers['upload-length'] !== undefined;
	return request.method === 'HEAD' || request.method === 'PATCH' || request.method === 'DELETE';
}

/**
 * Answers one request of a resumable upload. Every request signs the caller in again and checks
 * the app is on for them; an upload can only be continued by who started it, for the same route
 * and parameters. Starting one also asks the route's `library`, so a caller who may not upload
 * is refused before any bytes are sent.
 *
 * @returns False when no upload route matches, so the caller answers 404 as usual.
 */
export async function answerResumableUpload(
	request: FastifyRequest, reply: FastifyReply, apps: Apps<any>, appId: string, suffix: string,
	authorize: (request: FastifyRequest, appId: string) => Promise<{ id: string }>,
	matchPath: (pattern: string, path: string) => Record<string, string> | undefined,
): Promise<boolean> {
	const target = find(apps, appId, suffix, request.method === 'POST', matchPath);
	if (!target) return false;
	reply.header('Tus-Resumable', TUS_VERSION).header('Cache-Control', 'no-store');
	const actor = await authorize(request, appId);
	if (!actor?.id) throw new AppRouteError(401, 'Please sign in.');
	if (!await apps.plugins.allows(appId, target.params)) { reply.code(404).send({ message: 'App is unavailable.' }); return true; }
	const query = request.query as Record<string, unknown>;
	// Every request of an upload passes the host's rules, as a one-request upload does.
	await apps.checkRoute({ appId, route: target.route, actor, params: target.params, query });
	const service = apps.get(appId);
	const uploads = app().media.resumableUploads;
	const scope = `${appId} ${target.route.path} ${JSON.stringify(target.params)}`;
	const upload = target.route.upload!;
	try {
		if (request.method === 'POST') {
			const name = fileName(request);
			if (!name) throw new AppRouteError(400, 'Send the file name in x-file-name or Upload-Metadata.');
			checkUploadName(upload, name);
			// Asked before any bytes arrive: a caller who may not use this library or route is refused here.
			if (upload.library) await upload.library({ service, actor, params: target.params, query });
			else await upload.accept?.({ service, actor, params: target.params, query, fileName: name });
			const started = await uploads.create({ owner: actor.id, scope, name, length: Number(request.headers['upload-length']), maxBytes: routeUploadMaxBytes(upload, name) });
			const [path, search = ''] = request.url.split('?');
			reply.code(201).header('Location', `${path!.replace(/\/$/, '')}/${started.id}${search ? `?${search}` : ''}`).header('Upload-Offset', '0').send();
			return true;
		}
		const found = await uploads.find(target.upload!, actor.id, scope);
		if (!found) throw new AppRouteError(404, 'This upload has expired or was cancelled. Start it again.');
		if (request.method === 'HEAD') {
			reply.code(200).header('Upload-Offset', String(found.offset)).header('Upload-Length', String(found.upload.length)).send();
			return true;
		}
		if (request.method === 'DELETE') {
			drain(request);
			await uploads.remove(found.upload.id);
			reply.code(204).send();
			return true;
		}
		// PATCH: one more part.
		if (request.headers['content-type'] !== UPLOAD_PART_TYPE) { drain(request); throw new AppRouteError(400, `Send each part as ${UPLOAD_PART_TYPE}.`); }
		const offset = Number(request.headers['upload-offset']);
		if (!Number.isSafeInteger(offset) || offset < 0) { drain(request); throw new AppRouteError(400, 'Send Upload-Offset.'); }
		// A client that lost the last answer sends the last part again: answer what finishing said.
		if (found.upload.result !== undefined) {
			drain(request);
			reply.code(200).header('Upload-Offset', String(found.upload.length)).send(found.upload.result);
			return true;
		}
		// A route that takes any file has no first bytes to check.
		const type = upload.types === 'any' ? null : MEDIA_UPLOAD_TYPES[mediaUploadTypeName(found.upload.name, upload.types)!];
		// One request at a time per upload, across processes, until its part is written and, for
		// the last part, the file stored and the answer saved.
		const release = await uploads.claim(found.upload.id).catch(error => { drain(request); throw error; });
		try {
			// Read again under the claim: another request may have finished it meanwhile.
			const current = await uploads.find(found.upload.id, actor.id, scope);
			if (!current) { drain(request); throw new AppRouteError(404, 'This upload has expired or was cancelled. Start it again.'); }
			if (current.upload.result !== undefined) {
				drain(request);
				reply.code(200).header('Upload-Offset', String(current.upload.length)).send(current.upload.result);
				return true;
			}
			const now = await uploads.append(current.upload, offset, request.body as Readable, type);
			if (now < current.upload.length) {
				reply.code(204).header('Upload-Offset', String(now)).send();
				return true;
			}
			const result = await finish(target, current.upload, service, actor, query);
			reply.code(target.route.status ?? 200).header('Upload-Offset', String(now)).send(result);
			return true;
		} finally {
			await release();
		}
	} catch (error) {
		if (error instanceof ResumableUploadConflict) throw new AppRouteError(409, error.message);
		if (error instanceof MediaUploadError) throw new AppRouteError(400, error.message);
		throw error;
	}
}

/**
 * Stores a finished upload through the route, as if it had arrived in one request, then keeps the
 * answer. A refused file ends the upload; any other failure keeps it, so the last part can be sent again.
 */
async function finish(target: Target, upload: ResumableUpload, service: unknown, actor: { id: string }, query: Record<string, unknown>): Promise<unknown> {
	const uploads = app().media.resumableUploads;
	try {
		const result = await callAppRoute(target.route, { service, actor, body: uploads.read(upload), params: target.params, query }, upload.name, upload.id);
		await uploads.finish(upload, result);
		return result;
	} catch (error) {
		if (error instanceof AppRouteError && error.statusCode < 500) await uploads.remove(upload.id);
		throw error;
	}
}

/**
 * The upload route a request names. Starting one names the route itself; the other requests
 * name the route's path followed by the upload's id.
 */
function find(apps: Apps<any>, appId: string, suffix: string, starting: boolean, matchPath: (pattern: string, path: string) => Record<string, string> | undefined): Target | undefined {
	for (const { route } of apps.routes().filter(item => item.appId === appId && item.route.upload && item.route.method === 'POST')) {
		const params = matchPath(starting ? route.path : `${route.path}/:__upload`, `/${suffix}`);
		if (!params) continue;
		const { __upload: upload, ...rest } = params;
		return { appId, route, params: rest, upload };
	}
}

/** The file name, from `x-file-name` (URI-encoded) or tus `Upload-Metadata` (`filename` or `name`, base64). */
function fileName(request: FastifyRequest): string | undefined {
	const header = request.headers['x-file-name'];
	if (typeof header === 'string' && header) { try { return decodeURIComponent(header); } catch { return; } }
	const metadata = request.headers['upload-metadata'];
	if (typeof metadata !== 'string') return;
	for (const pair of metadata.split(',')) {
		const [key, value = ''] = pair.trim().split(' ');
		if (key === 'filename' || key === 'name') return Buffer.from(value, 'base64').toString('utf8') || undefined;
	}
}

/** Discards a request body that will not be read. */
function drain(request: FastifyRequest): void {
	if (request.body instanceof Readable) request.body.resume();
}
