import { app } from '../server/appContext';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, MEDIA_UPLOAD_TYPES, VIDEO_UPLOAD_TYPES, type MediaFile } from '../media';

/** Widest image an agent sees; larger images are scaled down to it and sent as WebP. */
export const AGENT_IMAGE_WIDTH = 1600;

/** Most files one message can carry. */
export const MAX_AGENT_FILES = 8;

/**
 * Kinds of upload an agent can be given: images, documents and spreadsheets, which it reads, and
 * videos, which it is only told about (see {@link resolveAgentFiles}).
 */
export const AGENT_FILE_TYPES = [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES, ...VIDEO_UPLOAD_TYPES] as const;

/** Image types models see as pictures. SVG passes through the media renderer unchanged, so it is left out. */
const MODEL_IMAGE_TYPES = new Set<string>(IMAGE_UPLOAD_TYPES.map(type => MEDIA_UPLOAD_TYPES[type].mimeType));

/** Document types the model reads through the provider's file input. */
const MODEL_DOCUMENT_TYPES = new Set<string>(DOCUMENT_UPLOAD_TYPES.map(type => MEDIA_UPLOAD_TYPES[type].mimeType));

/** Video types: never sent to a model, which is told the file's name, id, type and size instead. */
const VIDEO_TYPES = new Set<string>(VIDEO_UPLOAD_TYPES.map(type => MEDIA_UPLOAD_TYPES[type].mimeType));

/** Spreadsheet types whose rows `read_attached_rows` can read. */
export const SPREADSHEET_TYPES = new Set<string>(['text/csv', 'text/tab-separated-values', MEDIA_UPLOAD_TYPES.xlsx.mimeType]);

/**
 * Prefix of a file part that still names a media file. Input is built with these inside
 * admission transactions and read only just before the provider call.
 */
const MEDIA_FILE = 'db3-media:';

/** Where an uploaded copy of a media file is remembered, by provider account. */
const PROVIDER_FILES = 'aiFiles';

/** One part of a user message the model reads. */
export type AgentUserContent =
	| { type: 'input_text'; text: string }
	| { type: 'input_image'; image: string; detail: 'auto' }
	| { type: 'input_file'; file: { id: string } };

/**
 * Checks the media file ids attached to an agent message.
 *
 * @param files - Media file ids from the application, which has already checked the caller may use them.
 * @returns The ids, or none.
 */
export function agentFileIds(files: readonly string[] | undefined): string[] {
	if (!files?.length) return [];
	if (files.length > MAX_AGENT_FILES) throw new Error(`Attach at most ${MAX_AGENT_FILES} files to one message.`);
	if (files.some(id => typeof id !== 'string' || !id)) throw new Error('File ids must be media file ids.');
	return [...files];
}

/**
 * Refuses attached files a model cannot read, before a message is accepted.
 * Call it outside transactions: it reads the media files.
 *
 * @param files - Media file ids.
 */
export async function assertAgentFiles(files: readonly string[]): Promise<void> {
	for (const id of files) {
		const file = await app().media.file(id);
		if (!file) throw new Error(`Attached file ${id} no longer exists.`);
		const type = file.mimeType ?? '';
		if (!MODEL_IMAGE_TYPES.has(type) && !MODEL_DOCUMENT_TYPES.has(type) && !VIDEO_TYPES.has(type)) throw new Error(`${file.name ?? id} is not a file the AI can read.`);
	}
}

/**
 * Builds the content of a user message: its text, then a part naming each attached media file.
 * Nothing is read here; {@link resolveAgentFiles} turns the parts into what the model reads.
 *
 * @param text - Message text.
 * @param files - Media file ids.
 * @returns Plain text when nothing is attached, otherwise text and file parts.
 */
export function agentUserContent(text: string, files: readonly string[] | undefined): string | AgentUserContent[] {
	if (!files?.length) return text;
	return [{ type: 'input_text', text }, ...files.map(id => ({ type: 'input_file' as const, file: { id: `${MEDIA_FILE}${id}` } }))];
}

/**
 * Reads every media file named in model input. Images become data URLs scaled for the model;
 * documents are uploaded to the provider once, streamed, and sent by the provider's file id,
 * after a line naming the file and its media id; a Word document's pictures follow it as images. Videos become a line naming the file, its id,
 * type and size: models cannot watch them, and they are too large to send. A file that can no longer be read becomes a
 * short note, so one deleted file never stops a conversation.
 *
 * @param input - Model input items.
 * @param cache - Parts already read in this run, by media file id.
 * @param rowsTool - Whether the run offers `read_attached_rows`.
 * @returns The input with readable parts in place of media names.
 */
export async function resolveAgentFiles<T>(input: T[], cache = new Map<string, Promise<AgentUserContent[]>>(), rowsTool = true): Promise<T[]> {
	return Promise.all(input.map(async item => {
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some(isMediaFile)) return item;
		const parts = await Promise.all(content.map(part => isMediaFile(part) ? cached(part.file.id.slice(MEDIA_FILE.length), cache, rowsTool) : [part]));
		return { ...item, content: parts.flat() };
	}));
}

/**
 * Every media file attached in a conversation: those named in earlier input and the new ones.
 *
 * @param input - Model input before files are read.
 * @param files - Files attached to the new message.
 */
export function attachedFileIds(input: readonly unknown[], files: readonly string[]): Set<string> {
	const ids = new Set(files);
	for (const item of input) {
		const content = (item as { content?: unknown }).content;
		if (Array.isArray(content)) for (const part of content) if (isMediaFile(part)) ids.add(part.file.id.slice(MEDIA_FILE.length));
	}
	return ids;
}

/** Whether resolved input sends a document, which only the OpenAI provider can read by file id. */
export function sendsProviderFiles(input: unknown[]): boolean {
	return input.some(item => {
		const content = (item as { content?: unknown }).content;
		return Array.isArray(content) && content.some(part => (part as { type?: unknown })?.type === 'input_file');
	});
}

/** Whether a content part still names a media file. */
function isMediaFile(part: unknown): part is { file: { id: string } } {
	return (part as { type?: unknown })?.type === 'input_file' && String((part as { file?: { id?: unknown } }).file?.id).startsWith(MEDIA_FILE);
}

/** Reads one file once per run. */
function cached(id: string, cache: Map<string, Promise<AgentUserContent[]>>, rowsTool: boolean): Promise<AgentUserContent[]> {
	let parts = cache.get(id);
	if (!parts) cache.set(id, parts = agentFileParts(id, rowsTool));
	return parts;
}

/**
 * Reads one media file for a model.
 *
 * @param id - Media file id.
 * @param rowsTool - Whether the run offers `read_attached_rows`, so a spreadsheet's note can point to it.
 * @returns The parts the model reads, or a note when it cannot be read.
 */
async function agentFileParts(id: string, rowsTool: boolean): Promise<AgentUserContent[]> {
	const file = await app().media.file(id);
	const missing: AgentUserContent[] = [{ type: 'input_text', text: `(An attached file, ${file?.name ?? id}, can no longer be shown.)` }];
	if (!file) return missing;
	try {
		if (MODEL_IMAGE_TYPES.has(file.mimeType ?? '')) return [await imagePart(file)];
		if (VIDEO_TYPES.has(file.mimeType ?? '')) return [{ type: 'input_text', text: `Attached video ${file.name} (id ${id}, ${file.mimeType}, ${megabytes(file)}). Videos are not sent to you, so you cannot watch it in this chat; use your tools to work with the file.` }];
		if (!MODEL_DOCUMENT_TYPES.has(file.mimeType ?? '')) return missing;
		const rows = rowsTool && SPREADSHEET_TYPES.has(file.mimeType ?? '') ? ' Call read_attached_rows with this id to read any of its rows.' : '';
		return [{ type: 'input_text', text: `Attached file ${file.name} (id ${id}).${rows}` }, { type: 'input_file', file: { id: await providerFileId(file) } }, ...await documentImageParts(file)];
	} catch (error) {
		app().log.warn({ action: 'agent-file:unreadable', mediaFileId: id, err: error }, 'An attached file could not be read for the model.');
		return missing;
	}
}

/**
 * The pictures inside a Word document, which the provider reads as text only: each is shown as an
 * image after a line giving its media id, alternative text and the text around it, so the model
 * knows where it sat and can use it by id. Nothing when the file has none or they cannot be read.
 */
async function documentImageParts(file: MediaFile): Promise<AgentUserContent[]> {
	try {
		const { images, skipped } = await app().media.documentImages(file);
		const parts: AgentUserContent[] = [];
		for (const [index, image] of images.entries()) {
			const alt = image.alt ? `, described as "${image.alt}"` : '';
			const place = [image.before && `after "…${image.before}"`, image.after && `before "${image.after}…"`].filter(Boolean).join(' and ');
			parts.push({ type: 'input_text', text: `Picture ${index + 1} of ${images.length} in ${file.name} (id ${image.file.id})${alt}${place ? `, ${place}` : ''}:` }, await imagePart(image.file));
		}
		if (skipped.length) parts.push({ type: 'input_text', text: `${file.name} also has pictures not shown to you: ${skipped.join(', ')}.` });
		return parts;
	} catch (error) {
		app().log.warn({ action: 'agent-file:document-images', mediaFileId: file.id, err: error }, 'The pictures in an attached document could not be read for the model.');
		return [];
	}
}

/** A file's size in megabytes, for a note. */
function megabytes(file: MediaFile): string {
	return `${Math.max(0.1, Math.round(Number(file.size ?? 0) / 1024 / 1024 * 10) / 10)} MB`;
}

/** Reads a media image scaled for a model as a data URL. */
async function imagePart(file: MediaFile): Promise<AgentUserContent> {
	const image = await app().media.renderImage(file, { width: AGENT_IMAGE_WIDTH });
	if (!MODEL_IMAGE_TYPES.has(image.mimeType)) {
		image.stream.destroy();
		throw new Error(`Rendered ${image.mimeType}, which models cannot read.`);
	}
	const chunks: Buffer[] = [];
	for await (const chunk of image.stream) chunks.push(Buffer.from(chunk));
	return { type: 'input_image', image: `data:${image.mimeType};base64,${Buffer.concat(chunks).toString('base64')}`, detail: 'auto' };
}

/**
 * The provider's id for a media document, uploading it the first time. The id is kept in the
 * media file's metadata under the provider account, so each file is uploaded once per account.
 */
async function providerFileId(file: MediaFile): Promise<string> {
	const account = app().ai.fileAccount();
	const meta = (file.meta ?? {}) as Record<string, unknown>;
	const known = (meta[PROVIDER_FILES] as Record<string, string> | undefined)?.[account];
	if (known) return known;
	const uploaded = await app().ai.uploadFile({ stream: await app().media.readFileStream(file), name: file.name ?? `${file.id}`, mimeType: file.mimeType ?? 'application/octet-stream' });
	file.meta = { ...meta, [PROVIDER_FILES]: { ...(meta[PROVIDER_FILES] as Record<string, string> | undefined), [uploaded.account]: uploaded.id } };
	await file.save();
	return uploaded.id;
}

/**
 * Reads the media file ids saved on a message's metadata.
 *
 * @param metadata - Saved message metadata.
 * @returns The ids, or undefined when the message has none.
 */
export function savedAgentFiles(metadata: unknown): string[] | undefined {
	const files = (metadata as { files?: unknown } | null | undefined)?.files;
	return Array.isArray(files) && files.length && files.every(id => typeof id === 'string') ? files : undefined;
}
