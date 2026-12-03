import type { ZodType } from 'zod';
import type { AppRoute, AppRouteContext } from './contracts';
import { Readable } from 'node:stream';
import { AppRouteError } from './AppRouteError';
import { MediaUploadError } from '../media/upload/MediaUploadError';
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
 * is stored first and reaches `handle` as `file`.
 */
export async function callAppRoute<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>, fileName?: string): Promise<unknown> {
	const input = route.input;
	const checked: AppRouteContext<TService> = {
		...context,
		params: parse(input?.params, context.params, 'params') as AppRouteContext<TService>['params'],
		query: parse(input?.query, context.query, 'query') as AppRouteContext<TService>['query'],
	};
	if (route.upload) return route.handle({ ...checked, body: undefined, file: await storeRouteUpload(route, checked, fileName) });
	if (context.body instanceof Readable) {
		context.body.destroy();
		throw new AppRouteError(400, 'Send JSON.');
	}
	return route.handle({ ...checked, body: parse(input?.body, context.body, 'body') });
}

/** Stores the file an upload route receives, once the route has chosen its library. */
async function storeRouteUpload<TService>(route: AppRoute<TService>, context: AppRouteContext<TService>, fileName: string | undefined) {
	const upload = route.upload!;
	const stream = context.body;
	if (!(stream instanceof Readable)) throw new AppRouteError(400, 'Send the file as application/octet-stream.');
	try {
		const library = await upload.library({ service: context.service, actor: context.actor, params: context.params, query: context.query });
		if (!fileName) throw new AppRouteError(400, 'Send the file name in x-file-name.');
		return (await app().media.storeUpload({ library, stream, name: fileName, types: upload.types, maxBytes: upload.maxBytes, folderPath: upload.folderPath, source: 'upload' })).file;
	} catch (error) {
		stream.destroy();
		if (error instanceof MediaUploadError) throw new AppRouteError(400, error.message);
		throw error;
	}
}
