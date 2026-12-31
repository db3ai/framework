import { posix } from 'node:path';
import { Readable } from 'node:stream';
import type { App } from '@db3.ai/app';
import { AGENT_WRITABLE_FILE_TYPES } from '@db3.ai/app/ai';
import { MEDIA_ITEM_TYPE, MediaFile, MediaItem, MediaItemUnavailableError, MediaLibrary, MediaPathConflictError } from '@db3.ai/app/media';
import { viewLink } from '@db3.ai/app/views';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors';
import { ownedWorkspace, type ScopeParams } from './noteWorkspaces';
import { workspaceFileScope } from '../ai/workspaceFileScope';

const collection = '/api/note-workspaces/:organization/files';
const member = collection + '/:item';
const itemId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const writeError = 'Supply a supported path and bounded text content.';
type Member = ScopeParams & { item: string };

/** Validates and canonicalizes the text file path before writing any private bytes. */
function target(value: string) {
	if (value.length > 300) throw new HttpError(400, writeError);
	const raw = value.trim().replace(/\\/g, '/');
	if (raw.endsWith('/') || raw.split('/').some(segment => segment === '..' || segment.trim() !== segment
		|| Buffer.byteLength(segment) > 255 || /\p{Cc}/u.test(segment))) {
		throw new HttpError(400, writeError);
	}
	const path = posix.normalize('/' + raw);
	const type = workspaceTextType(path);
	if (!type) throw new HttpError(400, writeError);
	return { path, type };
}

/** Matches the same allowlisted text types for path writes and item-specific revisions. */
function workspaceTextType(path: string) {
	const extension = posix.extname(path).slice(1).toLowerCase();
	return Object.hasOwn(AGENT_WRITABLE_FILE_TYPES, extension) ? AGENT_WRITABLE_FILE_TYPES[extension] : undefined;
}

/** Projects public metadata without exposing a disk, object key or workspace credential. */
function project(item: MediaItem, file: MediaFile) {
	const updatedAt = (item.get('updatedAt') ?? item.get('createdAt')) as Date | string | null;
	const origin = file.source === 'agent' ? file.meta : null;
	return {
		id: item.id!, path: item.path!, link: viewLink({ kind: 'file', id: item.id! }), version: file.id!,
		type: file.mimeType, size: file.size, updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
		...(typeof origin?.conversation === 'string' && typeof origin.run === 'string'
			? { writtenBy: { conversation: origin.conversation, run: origin.run } } : {}),
	};
}

/** Loads the current visible item only from the resolved workspace library. */
async function ownedFile(library: MediaLibrary | null, id: string): Promise<MediaItem> {
	if (!itemId.test(id)) throw new HttpError(400, 'Invalid file reference.');
	const item = library && await MediaItem.where({ library, id, type: MEDIA_ITEM_TYPE.file }).first();
	if (!item?.file?.id) throw new HttpError(404, 'File not found.');
	return item;
}

/** Exposes versioned private workspace files over the normal Notes session and Origin check. */
export function registerWorkspaceFiles(server: FastifyInstance, app: App, disk?: string): void {
	server.get<{ Params: ScopeParams }>(collection, async request => {
		const { scope } = await ownedWorkspace(app, request);
		const library = await MediaLibrary.where(workspaceFileScope(scope.id)).first();
		if (!library) return { files: [] };
		const rows: Record<string, unknown>[] = await MediaItem.where({ library, type: MEDIA_ITEM_TYPE.file }).toKnex()
			.orderByRaw('COALESCE(??, ??) DESC', ['updated_at', 'created_at']).orderBy('id', 'desc').limit(200);
		const items = rows.map(row => MediaItem.fromDb(row));
		if (!items.length) return { files: [] };
		const heads = await MediaFile.where({ library }).whereIn('id', items.map(item => item.file?.stringIdOrFail())).all();
		const byId = new Map(heads.map(file => [file.id, file]));
		return { files: items.flatMap(item => {
			const file = byId.get(item.file?.stringIdOrFail() ?? null);
			return file && !file.retiredAt ? [project(item, file)] : [];
		}) };
	});
	server.post<{ Params: ScopeParams; Body: unknown }>(collection, { bodyLimit: 6_010_000 }, async (request, reply) => {
		const { scope } = await ownedWorkspace(app, request);
		const input = request.body as { path?: unknown; content?: unknown } | null;
		if (!input || Object.keys(input).length !== 2 || typeof input.path !== 'string' ||
			typeof input.content !== 'string' || input.content.length > 1_000_000) {
			throw new HttpError(400, writeError);
		}
		const { path, type } = target(input.path);
		const library = await app.media.libraryFor({ ...workspaceFileScope(scope.id), defaultDisk: disk });
		const { item, file, created } = await app.media.storeItemVersion({
			library, path, stream: Readable.from([input.content]), mimeType: type,
		}).catch(error => {
			if (error instanceof MediaPathConflictError) throw new HttpError(409, 'The media path conflicts with the workspace tree.');
			throw error;
		});
		return reply.code(created ? 201 : 200).send({ file: project(item, file), created });
	});
	server.post<{ Params: Member; Body: unknown }>(member + '/versions', { bodyLimit: 6_010_000 }, async (request, reply) => {
		const { scope } = await ownedWorkspace(app, request);
		const input = request.body as { content?: unknown } | null;
		if (!input || Object.keys(input).length !== 1 || typeof input.content !== 'string' || input.content.length > 1_000_000) {
			throw new HttpError(400, 'Supply bounded text content.');
		}
		const library = await MediaLibrary.where(workspaceFileScope(scope.id)).first();
		const target = await ownedFile(library, request.params.item);
		const current = await MediaFile.where({ library: library!, id: target.file!.stringIdOrFail() }).whereNull('retiredAt').first();
		if (!current) throw new HttpError(404, 'File not found.');
		const type = workspaceTextType(target.path!);
		if (!type || type !== current.mimeType) throw new HttpError(415, 'This file cannot be edited as text.');
		const { item, file } = await app.media.storeVersion({ item: target, stream: Readable.from([input.content]) }).catch(error => {
			if (error instanceof MediaItemUnavailableError) throw new HttpError(404, 'File not found.');
			throw error;
		});
		return reply.code(201).send({ file: project(item, file) });
	});
	server.get<{ Params: Member; Querystring: { version?: string } }>(member, async (request, reply) => {
		const { scope } = await ownedWorkspace(app, request);
		const { version } = request.query;
		if (version !== undefined && (typeof version !== 'string' || !itemId.test(version))) throw new HttpError(400, 'Invalid file reference.');
		const library = await MediaLibrary.where(workspaceFileScope(scope.id)).first();
		const item = await ownedFile(library, request.params.item);
		const head = item.file!.stringIdOrFail();
		const file = await MediaFile.where({ library: library!, id: version ?? head }).first();
		if (!file || file.retiredAt || (file.id !== head && file.item !== item.id)) throw new HttpError(404, 'File not found.');
		const stream = await app.media.readFileStream(file);
		return reply.header('Content-Type', 'application/octet-stream')
			.header('Content-Length', String(file.size))
			.header('Content-Disposition', 'attachment')
			.header('Cache-Control', 'private, no-store')
			.header('X-Content-Type-Options', 'nosniff')
			.send(stream);
	});
	server.delete<{ Params: Member }>(member, async (request, reply) => {
		const { scope } = await ownedWorkspace(app, request);
		if (!itemId.test(request.params.item)) throw new HttpError(400, 'Invalid file reference.');
		const library = await MediaLibrary.where(workspaceFileScope(scope.id)).first();
		if (!library || !await app.media.deleteVersionedItem(library, request.params.item)) throw new HttpError(404, 'File not found.');
		return reply.code(204).send();
	});
}
