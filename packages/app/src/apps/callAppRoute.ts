import type { ZodType } from 'zod';
import type { AppRoute, AppRouteContext, AppRouteUpload } from './contracts';
import { PassThrough, Readable } from 'node:stream';
import { AppRouteError } from './AppRouteError';
import { MediaUploadError } from '../media/upload/MediaUploadError';
import { MEDIA_UPLOAD_TYPES, mediaUploadAccept, mediaUploadTypeName } from '../media/upload/mediaUploadTypes';
import { MediaFile } from '../media/MediaFile';
import { MediaItem } from '../media/MediaItem';
import { MEDIA_ITEM_TYPE } from '../media/constants';
import { AppRouteFile } from './AppRouteFile';
import { app } from '../server/appContext';

/**
 * Parses one part of a request with the route's schema, refusing it with the first problem found.
 * The value is passed as it came, so the schema's own nullability, optionality and defaults decide.
 */
function parse(schema: ZodType | undefined, value: unknown, part: string) {
	if (!schema) return value;
	const parsed = schema.safeParse(value);
	if (parsed.success) return parsed.data;
	const issue = parsed.error.issues[0]!;
	const where = [part, ...issue.path.map(String)].join('.');
	throw new AppRouteError(400, `${where}: ${issue.message}`);
}

/**
 * Runs a route's handler after checking the request against its declared input. HTTP and AI tool
 * calls both go through here, so a route accepts exactly the same calls from people and agents.
 * On an upload route `body` is the request stream and `fileName` the name sent with it; the file
 * is stored first and reaches `handle` as `file`. Only the server-side resumable session supplies
 * an upload ID, so a retry after a media commit can recover the original placement.
 */
export async function callAppRoute<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>, fileName?: string, uploadId?: string): Promise<unknown> {
	const input = route.input;
	const checked: AppRouteContext<TService> = {
		...context,
		params: parse(input?.params, context.params, 'params') as AppRouteContext<TService>['params'],
		query: parse(input?.query, context.query, 'query') as AppRouteContext<TService>['query'],
	};
	if (route.download) return sendRouteFile(route, checked);
	if (!route.handle) throw new Error(`${route.method} ${route.path} has no handle.`);
	if (route.upload && !route.upload.library) return route.handle({ ...checked, ...await receiveRouteUpload(route, checked, fileName) });
	if (route.upload) return route.handle({ ...checked, body: undefined, file: await storeRouteUpload(route, checked, fileName, uploadId) });
	if (context.body instanceof Readable) {
		context.body.destroy();
		throw new AppRouteError(400, 'Send JSON.');
	}
	return route.handle({ ...checked, body: parse(input?.body, context.body, 'body') });
}

/**
 * The file a download route sends, or its details when asked `?about`. The id is looked up only
 * in the route's library, as an item (latest version) or as one of an item's versions.
 */
async function sendRouteFile<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>): Promise<AppRouteFile | Record<string, unknown>> {
	if (context.body instanceof Readable) context.body.destroy();
	const id = context.params.file;
	if (!id || !/^[0-9A-Z]{26}$/.test(id)) throw new AppRouteError(400, 'Name the file by its id.');
	const library = await route.download!.library({ service: context.service, actor: context.actor, params: context.params, query: context.query });
	const item = await MediaItem.where({ library, id, type: MEDIA_ITEM_TYPE.file }).first();
	const file = item
		? await MediaFile.find(item.file!.stringIdOrFail())
		: await MediaFile.where({ library, id }).first();
	if (!file) throw new AppRouteError(404, 'That file is no longer available.');
	const owner = item ?? (file.item ? await MediaItem.where({ library, id: file.item }).first() : null);
	if ('about' in context.query) {
		const versions = owner ? await app().media.versions(owner) : [file];
		return { id: owner?.id ?? file.id, name: file.name, mimeType: file.mimeType, size: Number(file.size), version: file.id, versions: versions.map(version => ({ id: version.id, createdAt: version.get('createdAt'), ...writer(version.meta) })) };
	}
	return new AppRouteFile(file, range => app().media.readFileStream(file, range), !item, 'download' in context.query);
}

/** Stores the file an upload route receives, once the route has chosen its library. */
async function storeRouteUpload<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>, fileName: string | undefined, uploadId?: string) {
	const upload = route.upload!;
	const stream = context.body;
	if (!(stream instanceof Readable)) throw new AppRouteError(400, 'Send the file as application/octet-stream.');
	try {
		const library = await upload.library!({ service: context.service, actor: context.actor, params: context.params, query: context.query });
		if (!fileName) throw new AppRouteError(400, 'Send the file name in x-file-name.');
		if (upload.types === 'any') throw new Error(`${route.method} ${route.path} stores files in media, so it names the kinds it takes.`);
		return (await app().media.storeUpload({ library, stream, name: fileName, types: upload.types, maxBytes: routeUploadMaxBytes(upload, fileName), folderPath: upload.folderPath, source: 'upload', uploadId })).file;
	} catch (error) {
		stream.destroy();
		if (error instanceof MediaUploadError) throw new AppRouteError(400, error.message);
		throw error;
	}
}

/**
 * Hands a route without a library the file itself, after `accept` and the kind check, as a stream
 * that fails once it passes the route's size, so `handle` can keep it wherever it keeps files.
 */
async function receiveRouteUpload<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>, fileName: string | undefined): Promise<{ body: Readable; fileName: string }> {
	const upload = route.upload!;
	const stream = context.body;
	if (!(stream instanceof Readable)) throw new AppRouteError(400, 'Send the file as application/octet-stream.');
	try {
		if (!fileName) throw new AppRouteError(400, 'Send the file name in x-file-name.');
		checkUploadName(upload, fileName);
		await upload.accept?.({ service: context.service, actor: context.actor, params: context.params, query: context.query, fileName });
	} catch (error) { stream.destroy(); throw error; }
	return { body: limited(stream, routeUploadMaxBytes(upload, fileName), fileName), fileName };
}

/** Refuses a file whose name is not one of the route's kinds. */
export function checkUploadName(upload: AppRouteUpload<any>, name: string): void {
	if (upload.types === 'any' || mediaUploadTypeName(name, upload.types)) return;
	throw new AppRouteError(400, `Attach a ${[...new Set(upload.types.map(item => MEDIA_UPLOAD_TYPES[item].label))].join(', ')} file (${mediaUploadAccept(upload.types)}).`);
}

/** Passes a stream through, failing it with a 400 once more than `max` bytes have gone by. */
function limited(stream: Readable, max: number, name: string): Readable {
	let seen = 0;
	const out = new PassThrough();
	stream.on('data', (chunk: Buffer) => {
		seen += chunk.length;
		if (seen > max) { stream.destroy(); out.destroy(new AppRouteError(400, `${name} is larger than ${max} bytes.`)); return; }
		if (!out.write(chunk)) stream.pause();
	});
	out.on('drain', () => stream.resume());
	stream.on('end', () => out.end());
	stream.on('error', error => out.destroy(error));
	return out;
}

/**
 * Largest file an upload route takes with this name: the size for its kind, or the route's own.
 *
 * @param upload - The route's upload settings.
 * @param name - File name as sent; its extension decides the kind.
 */
export function routeUploadMaxBytes(upload: AppRouteUpload<any>, name: string): number {
	const type = upload.types === 'any' ? undefined : mediaUploadTypeName(name, upload.types);
	return (type && upload.maxBytesByType?.[type]) ?? upload.maxBytes;
}

/** The chat and run that wrote a version, when an agent did (see `file_write`). */
function writer(meta: Record<string, unknown> | null | undefined): { conversation: string | null; run: string | null } {
	return { conversation: typeof meta?.conversation === 'string' ? meta.conversation : null, run: typeof meta?.run === 'string' ? meta.run : null };
}
