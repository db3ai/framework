import { Readable } from 'node:stream';
import type { App } from '@db3.ai/app';
import { BrowserCapture, BrowserCaptureError, type BrowserCaptureOptions } from '@db3.ai/app/network/playwright';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, ImageReconstructionError, imageVariantOptionsFromSearchParams, ImageVariantRequestError, matchesUploadSignature, MEDIA_UPLOAD_TYPES, MediaFile, type MediaItem, MediaLibrary, MediaPlacementError, UPLOAD_SIGNATURE_BYTES, type MediaUploadType } from '@db3.ai/app/media';
import type { StorageVisibility } from '@db3.ai/app/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { reviewSecurityReport } from '../ai/SecurityReviewAgent';
import { Note } from '../models/Note';
import { NoteAttachment, noteAttachmentLibrary } from '../models/NoteAttachment';
import { HttpError } from './errors';
import { requireUser } from './session';

const mimeType = 'application/octet-stream';
const modelTypes = [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES].map(type => MEDIA_UPLOAD_TYPES[type]);
const previewTypes = new Set<string>([...IMAGE_UPLOAD_TYPES.map(type => MEDIA_UPLOAD_TYPES[type].mimeType), 'image/avif']);
const defaultMaxBytes = 1 << 20;
const canonicalMaxBytes = 32 * 1024 * 1024;
const idPattern = '^[0-9A-HJKMNP-TV-Z]{26}$';
const filename = /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,119}$/;
const collection = '/api/notes/:id/attachments';
const member = `${collection}/:fileId`;
const publicImages = '/api/notes/:id/public-images';
const noteParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: idPattern } } };
const fileParams = { type: 'object', required: ['id', 'fileId'], properties: { ...noteParams.properties, fileId: { type: 'string', pattern: idPattern } } };

type UploadSignature = MediaUploadType | 'avif';

/** Registers scoped attachment and public raster routes with isolated stream parsers. */
export async function registerNoteAttachments(server: FastifyInstance, app: App, disk?: string, maxBytes = defaultMaxBytes, captureOptions?: BrowserCaptureOptions): Promise<void> {
	if (disk) app.storage.disk(disk);
	registerPageCapture(server, app, maxBytes, captureOptions, disk);
	registerAttachmentTree(server, app);
	server.post<{ Params: { id: string; fileId: string } }>(member + '/security-review', {
		schema: { params: fileParams }, bodyLimit: 1_024,
	}, async (request, reply) => {
		const note = await ownedNote(app, request);
		if (request.body !== undefined) throw new HttpError(400, 'Select a saved report attachment without a request body.');
		const file = await requireNoteAttachment(note.id!, request.params.fileId);
		reply.header('Cache-Control', 'private, no-store');
		return reviewSecurityReport(app, note.owner!, request.params.id, request.params.fileId, file);
	});
	await server.register(async function notesAttachments(routes) {
		routes.removeAllContentTypeParsers();
		routes.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
		routes.get<{ Params: { id: string } }>(collection, { schema: { params: noteParams } }, async request => {
			const note = await ownedNote(app, request);
			const library = await MediaLibrary.where(libraryScope(note.id!)).first();
			if (!library) return { attachments: [] };
			const links = await NoteAttachment.where('note', note).orderBy('file', 'desc').limit(100).all();
			const files = await MediaFile.where('library', library).whereIn('id', links.map(link => link.file?.id))
				.orderBy('id', 'desc').all();
			return { attachments: files.map(project) };
		});
		routes.post<{ Params: { id: string }; Body: Readable }>(collection, { schema: { params: noteParams } }, async (request, reply) => {
			const note = await ownedNote(app, request);
			const declared = request.headers['content-type'];
			const modelType = modelTypes.find(type => type.mimeType === declared);
			if (declared !== mimeType && !modelType) throw new HttpError(415, 'Use application/octet-stream or a supported image or document type.');
			const name = verifyUploadHeaders(request, maxBytes);
			const attachment = await storeNoteAttachment(app, note, name, request.body, maxBytes, modelType, disk);
			return reply.code(201).send({ attachment });
		});
		for (const [path, visibility] of [[collection + '/image', 'private'], [publicImages, 'public']] as const) {
			routes.post<{ Params: { id: string }; Body: Readable }>(path, { schema: { params: noteParams } }, async (request, reply) => {
				const note = await ownedNote(app, request);
				const declared = request.headers['content-type'];
				const signature = declared === 'image/avif' ? 'avif' : modelTypes.find(type => 'image' in type && type.mimeType === declared);
				if (!declared || !signature) throw new HttpError(415, 'Use a supported raster image type.');
				const limit = Math.min(maxBytes, canonicalMaxBytes);
				const name = verifyUploadHeaders(request, limit);
				const attachment = await storeReconstructedAttachment(app, note, name, declared, request.body, limit, signature, visibility, disk);
				reply.code(201);
				if (visibility === 'public') reply.header('Location', `/api/notes/${note.id}/public-images/${attachment.id}`);
				return { attachment };
			});
		}
		routes.get<{ Params: { id: string; fileId: string } }>(publicImages + '/:fileId', { schema: { params: fileParams } }, async (request, reply) => {
			const file = await requireNoteAttachment(request.params.id, request.params.fileId);
			if (file.visibility !== 'public' || !file.mimeType || !previewTypes.has(file.mimeType)) {
				throw new HttpError(404, 'Attachment not found.');
			}
			const stream = await app.media.readFileStream(file);
			return reply.header('Content-Type', file.mimeType)
				.header('Content-Length', String(file.size))
				.header('Cache-Control', 'no-store')
				.header('X-Content-Type-Options', 'nosniff')
				.send(stream);
		});
		routes.get<{ Params: { id: string; fileId: string } }>(member, { schema: { params: fileParams } }, async (request, reply) => {
			const file = await ownedAttachment(app, request);
			const stream = await app.media.readFileStream(file);
			return reply.header('Content-Type', mimeType)
				.header('Content-Length', String(file.size))
				.header('Content-Disposition', `attachment; filename="${file.name}"`)
				.header('Cache-Control', 'private, no-store')
				.header('X-Content-Type-Options', 'nosniff')
				.send(stream);
		});
		routes.get<{ Params: { id: string; fileId: string } }>(member + '/image', { schema: { params: fileParams } }, async (request, reply) => {
			const file = await ownedAttachment(app, request);
			const options = previewOptions(request.url);
			if (!file.mimeType || !previewTypes.has(file.mimeType)) throw new HttpError(422, 'Attachment cannot be previewed as an image.');
			const image = await previewImage(app, file, options);
			return reply.header('Content-Type', image.mimeType)
				.header('Cache-Control', 'private, no-store')
				.header('X-Content-Type-Options', 'nosniff')
				.send(image.stream);
		});
		routes.delete<{ Params: { id: string; fileId: string } }>(member, { schema: { params: fileParams } }, async (request, reply) => {
			await app.media.deleteFile(await ownedAttachment(app, request));
			return reply.code(204).send();
		});
	});
}

/** Registers the JSON actions that browse and place already-adopted private files. */
function registerAttachmentTree(server: FastifyInstance, app: App): void {
	server.get<{ Params: { id: string } }>('/api/notes/:id/attachment-tree', {
		schema: { params: noteParams },
	}, async (request, reply) => {
		const note = await ownedNote(app, request);
		const library = await MediaLibrary.where(libraryScope(note.id!)).first();
		reply.header('Cache-Control', 'private, no-store');
		if (!library) return { items: [] };
		const links = await NoteAttachment.where('note', note).all();
		const adopted = new Set(links.map(link => link.file?.id));
		const items = await app.media.items(library);
		return { items: items.filter(item => !item.file || adopted.has(item.file.id)).map(projectPlacement) };
	});
	server.post<{ Params: { id: string; fileId: string }; Body: { folderPath?: string; name?: string; meta?: Record<string, unknown> | null } }>(
		member + '/placements', {
			bodyLimit: 16_384,
			schema: { params: fileParams, body: { type: 'object', additionalProperties: false, properties: {
				folderPath: { type: 'string' }, name: { type: 'string' }, meta: { type: ['object', 'null'] },
			} } },
		}, async (request, reply) => {
			const file = await ownedAttachment(app, request);
			try {
				const item = await app.media.attachFile({ ...request.body, library: file.library.stringIdOrFail(), file });
				return reply.code(201).header('Cache-Control', 'private, no-store').send({ item: projectPlacement(item) });
			} catch (error) {
				if (error instanceof MediaPlacementError) throw new HttpError(400, error.message);
				throw error;
			}
		},
	);
}

/** Projects the scope-local browser relationships used by any Notes client. */
function projectPlacement(item: MediaItem) {
	return {
		id: item.id, rootId: item.root?.id ?? null, parentId: item.parent?.id ?? null, fileId: item.file?.id ?? null,
		type: item.type, name: item.name, path: item.path, meta: item.meta ?? null,
	};
}

/** Captures a viewport only after authorizing its destination note and adopts a complete image. */
function registerPageCapture(server: FastifyInstance, app: App, maxBytes: number, options?: BrowserCaptureOptions, disk?: string): void {
	const capture = options ? new BrowserCapture(options) : undefined;
	server.post<{ Params: { id: string } }>(collection + '/capture', {
		schema: { params: noteParams }, bodyLimit: 4_096,
	}, async (request, reply) => {
		await ownedNote(app, request);
		const input = request.body as { url?: unknown } | null;
		if (!input || typeof input.url !== 'string' || Object.keys(input).length !== 1) {
			return reply.code(400).send({ code: 'invalid_capture', message: 'Supply one HTTP or HTTPS page URL.' });
		}
		if (!capture) return reply.code(503).send({ code: 'capture_unavailable', message: 'Page capture is unavailable.' });
		const cancelled = new AbortController();
		/** Releases the browser operation when the HTTP requester disconnects. */
		const disconnect = () => cancelled.abort();
		reply.raw.once('close', disconnect);
		let bytes: Buffer;
		try {
			bytes = await capture.capture(input.url, maxBytes, cancelled.signal);
		} catch (error) {
			if (!(error instanceof BrowserCaptureError)) throw error;
			const [status, code, message] = captureFailure[error.code];
			return reply.code(status).send({ code, message });
		} finally {
			reply.raw.removeListener('close', disconnect);
		}
		const note = await ownedNote(app, request);
		if (reply.raw.destroyed) return reply;
		if (!note.owner) throw new HttpError(404, 'Note not found.');
		const attachment = await storeNoteAttachment(app, note, 'page-capture.png', Readable.from([bytes]), maxBytes, MEDIA_UPLOAD_TYPES.png, disk, note.owner);
		return reply.code(201).send({ attachment });
	});
}

const captureFailure = {
	invalid: [400, 'invalid_capture', 'Supply one HTTP or HTTPS page URL.'],
	destination: [400, 'capture_destination', 'The page is outside the capture destination policy.'],
	size: [413, 'capture_too_large', 'The screenshot exceeds the attachment limit.'],
	timeout: [504, 'capture_timeout', 'The page did not finish capturing in time.'],
	unavailable: [502, 'capture_unavailable', 'The page could not be captured.'],
} as const;

/** Applies the same filename, declared byte limit, and empty body checks to both upload routes. */
function verifyUploadHeaders(request: FastifyRequest<{ Body: Readable }>, maxBytes: number): string {
	const name = request.headers['x-filename'];
	if (typeof name !== 'string' || !filename.test(name) || name.endsWith(' ')) {
		throw new HttpError(400, 'Supply a valid attachment filename.');
	}
	if (Number(request.headers['content-length']) > maxBytes) throw new HttpError(413, 'Attachment exceeds the upload limit.');
	if (!request.body || request.headers['content-length'] === '0') throw new HttpError(400, 'Supply a nonempty attachment.');
	return name;
}

/** Parses only the managed image width and maps invalid values to the public response. */
function previewOptions(url: string): { width?: number } {
	try {
		return imageVariantOptionsFromSearchParams(new URL(url, 'http://notes.invalid').searchParams) ?? {};
	} catch (error) {
		if (error instanceof ImageVariantRequestError) throw new HttpError(400, error.message);
		throw error;
	}
}

/** Converts renderer failures to stable preview responses without exposing diagnostic data. */
async function previewImage(app: App, file: MediaFile, options: { width?: number }) {
	try {
		return await app.media.renderImage(file, options);
	} catch (error) {
		if (hasErrorCode(error, 'ENOENT')) throw new HttpError(404, 'Attachment not found.');
		if (hasErrorCode(error, 'image_render_capacity')) throw new HttpError(503, 'Image preview is temporarily unavailable.');
		throw new HttpError(502, 'Attachment image preview could not be generated.');
	}
}

/** Adopts verified content into an already authorized note and returns its public attachment metadata. */
export async function storeNoteAttachment(app: App, note: Note, name: string, body: Readable, maxBytes = defaultMaxBytes, modelType?: MediaUploadType, disk?: string, requiredOwner?: string) {
	const library = await app.media.libraryFor(libraryScope(note.id!));
	const file = await storeAttachment(app, library, name, body, maxBytes, modelType, disk);
	return finishNoteAttachment(app, note, file, requiredOwner);
}

/** Uses the framework reconstruction path and adopts only the fully stored result. */
async function storeReconstructedAttachment(app: App, note: Note, name: string, type: string, body: Readable, maxBytes: number, signature: UploadSignature, visibility: StorageVisibility, disk?: string) {
	const library = await app.media.libraryFor(libraryScope(note.id!));
	let file: MediaFile;
	try {
		({ file } = await app.media.storeReconstructedVisibleImageStream({
			library, disk, name, mimeType: type, source: 'notes.attachment', visibility,
			stream: Readable.from(boundedBody(body, maxBytes, signature, true), { objectMode: false }),
		}));
	} catch (error) {
		if (error instanceof ImageReconstructionError) throw invalidImage();
		throw error;
	}
	return finishNoteAttachment(app, note, file, visibility === 'public' ? note.owner! : undefined);
}

/** Links the stored file to the note and retires it if the note was removed concurrently. */
async function finishNoteAttachment(app: App, note: Note, file: MediaFile, requiredOwner?: string) {
	try {
		if (requiredOwner === undefined) {
			await NoteAttachment.create({ note, file }).save();
		} else {
			// Keep the verified owner from changing between authorization and attachment adoption.
			await app.db.knex.transaction(async transaction => {
				const owned = await transaction(Note.table).where({ id: note.id, owner_id: requiredOwner }).select('id').forUpdate().first();
				if (!owned) throw new HttpError(404, 'Note not found.');
				await new NoteAttachment({ note, file }, { db: transaction }).save();
			});
		}
	} catch (error) {
		if (!hasErrorCode(error, 'ER_NO_REFERENCED_ROW_2') && !(error instanceof HttpError && error.statusCode === 404)) throw error;
		await app.media.deleteFile(file);
		throw new HttpError(404, 'Note not found.');
	}
	return project(file);
}

/** Recognizes a definite SQL constraint failure without matching database messages. */
export function hasErrorCode(error: unknown, code: string): boolean {
	return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}

/** Resolves the library from a note already authorized by this app. */
function libraryScope(id: string) {
	return { ...noteAttachmentLibrary, scopeId: id };
}

/** Streams the upload and preserves its admission failure through storage error wrapping. */
async function storeAttachment(app: App, library: MediaLibrary, name: string, body: Readable, maxBytes: number, modelType?: MediaUploadType, disk?: string): Promise<MediaFile> {
	try {
		return await app.media.storeFileStream({
			library, disk, name, mimeType: modelType?.mimeType ?? mimeType,
			stream: Readable.from(boundedBody(body, maxBytes, modelType), { objectMode: false }),
			visibility: 'private', source: 'notes.attachment',
		});
	} catch (error) {
		for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
			if (cause instanceof HttpError) throw cause;
		}
		throw error;
	}
}

/** Validates the session and checks note ownership before accessing any attachment. */
async function ownedNote(app: App, request: FastifyRequest<{ Params: { id: string } }>): Promise<Note> {
	const user = await requireUser(app, request);
	const note = await Note.where({ id: request.params.id, owner: user.id }).first();
	if (!note) throw new HttpError(404, 'Note not found.');
	return note;
}

/** Resolves a file only when it is adopted by the note and still in that note's library. */
async function ownedAttachment(app: App, request: FastifyRequest<{ Params: { id: string; fileId: string } }>): Promise<MediaFile> {
	const note = await ownedNote(app, request);
	return requireNoteAttachment(note.id!, request.params.fileId);
}

/** Confines each model attachment to the note whose owner has already been checked. */
export async function authorizeNoteFiles(note: Note, files: readonly string[]): Promise<void> {
	for (const id of files) {
		const file = await requireNoteAttachment(note.id!, id);
		if (!modelTypes.some(type => file.mimeType === type.mimeType)) throw new HttpError(400, 'Attach a supported image or document.');
	}
}

/** Resolves only adopted files in the note's own library. */
async function requireNoteAttachment(noteId: string, id: string): Promise<MediaFile> {
	const link = await NoteAttachment.where({ note: noteId, file: id }).first();
	const library = link && await MediaLibrary.where(libraryScope(noteId)).first();
	const file = library && await MediaFile.where({ id, library }).first();
	if (!file) throw new HttpError(404, 'Attachment not found.');
	return file;
}

/** Measures bytes under downstream backpressure and leaves the transport available for error responses. */
async function* boundedBody(body: Readable, maxBytes: number, type?: UploadSignature, canonical = false): AsyncGenerator<Buffer> {
	let size = 0;
	let signature = type;
	let avif: { end: number; brands: number } | undefined;
	const prefix: Buffer[] = [];
	for await (const chunk of body.iterator({ destroyOnReturn: false })) {
		const data = Buffer.from(chunk);
		size += data.length;
		if (size > maxBytes) throw new HttpError(413, 'Attachment exceeds the upload limit.');
		if (signature) {
			prefix.push(data);
			if (signature === 'avif') {
				if (size < 16) continue;
				avif ??= avifFileTypeBox(Buffer.concat(prefix, 16), maxBytes);
				if (size < avif.end) continue;
			} else if (size < UPLOAD_SIGNATURE_BYTES) continue;
			const first = Buffer.concat(prefix, size);
			if (!matchesAttachmentSignature(signature, first, avif)) throw signatureError(canonical);
			signature = undefined;
			prefix.length = 0;
			yield first;
		} else {
			yield data;
		}
	}
	if (size === 0) throw new HttpError(400, 'Supply a nonempty attachment.');
	if (signature) {
		const first = Buffer.concat(prefix, size);
		if (!matchesAttachmentSignature(signature, first, avif)) throw signatureError(canonical);
		yield first;
	}
}

/** Reads the AVIF file type box length before staging its bounded compatible-brand list. */
function avifFileTypeBox(head: Buffer, maxBytes: number): { end: number; brands: number } {
	if (head.toString('ascii', 4, 8) !== 'ftyp') throw invalidImage();
	const length = head.readUInt32BE(0);
	const brands = length === 1 ? 16 : 8;
	const end = length === 1 ? Number(head.readBigUInt64BE(8)) : length;
	if (end < brands + 8 || end % 4 !== 0 || end > maxBytes) throw invalidImage();
	return { end, brands };
}

/** Verifies the ordinary upload signature or the AVIF brand in the complete file type box. */
function matchesAttachmentSignature(type: UploadSignature, head: Buffer, avif?: { end: number; brands: number }): boolean {
	if (type !== 'avif') return matchesUploadSignature(type, head);
	if (!avif || head.length < avif.end) return false;
	const brandNames = ['avif', 'avis'];
	if (brandNames.includes(head.toString('ascii', avif.brands, avif.brands + 4))) return true;
	for (let offset = avif.brands + 8; offset < avif.end; offset += 4) {
		if (brandNames.includes(head.toString('ascii', offset, offset + 4))) return true;
	}
	return false;
}

/** Keeps invalid raster payloads distinct from ordinary upload admission failures. */
function signatureError(canonical: boolean): HttpError {
	return canonical ? invalidImage() : new HttpError(400, 'Attachment bytes do not match the declared file type.');
}

/** Returns the stable response for bytes that fail a declared raster format. */
function invalidImage(): HttpError {
	return new HttpError(422, 'Attachment image could not be reconstructed.');
}

/** Exposes metadata needed by callers without disclosing private disk paths. */
function project(file: MediaFile) {
	return { id: file.id, name: file.name, size: file.size, mimeType: file.mimeType };
}
