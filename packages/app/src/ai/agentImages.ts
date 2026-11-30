import { app } from '../server/appContext';

/** Widest image an agent sees; larger images are scaled down to it and sent as WebP. */
export const AGENT_IMAGE_WIDTH = 1600;

/** Most images one message can carry. */
export const MAX_AGENT_IMAGES = 8;

/** Image types models read. SVG passes through the media renderer unchanged, so it is left out. */
const MODEL_IMAGE_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif']);

/**
 * Prefix of an image part that still names a media file. Input is built with these inside
 * admission transactions and read into data URLs only just before the provider call.
 */
const MEDIA_IMAGE = 'db3-media:';

/** One part of a user message the model reads. */
export type AgentUserContent = { type: 'input_text'; text: string } | { type: 'input_image'; image: string; detail: 'auto' };

/**
 * Checks the media file ids attached to an agent message.
 *
 * @param images - Media file ids from the application, which has already checked the caller may use them.
 * @returns The ids, or none.
 */
export function agentImageIds(images: readonly string[] | undefined): string[] {
	if (!images?.length) return [];
	if (images.length > MAX_AGENT_IMAGES) throw new Error(`Attach at most ${MAX_AGENT_IMAGES} images to one message.`);
	if (images.some(id => typeof id !== 'string' || !id)) throw new Error('Image ids must be media file ids.');
	return [...images];
}

/**
 * Refuses attached images a model cannot read, before a message is accepted.
 * Call it outside transactions: it reads the media files.
 *
 * @param images - Media file ids.
 */
export async function assertAgentImages(images: readonly string[]): Promise<void> {
	for (const id of images) {
		const file = await app().media.file(id);
		if (!file) throw new Error(`Attached image ${id} no longer exists.`);
		if (!MODEL_IMAGE_TYPES.has(file.mimeType ?? '')) throw new Error(`${file.name ?? id} is not an image the AI can read.`);
	}
}

/**
 * Builds the content of a user message: its text, then a part naming each attached media image.
 * Nothing is read here; {@link resolveAgentImages} turns the parts into image data.
 *
 * @param text - Message text.
 * @param images - Media file ids.
 * @returns Plain text when nothing is attached, otherwise text and image parts.
 */
export function agentUserContent(text: string, images: readonly string[] | undefined): string | AgentUserContent[] {
	if (!images?.length) return text;
	return [{ type: 'input_text', text }, ...images.map(id => ({ type: 'input_image' as const, image: `${MEDIA_IMAGE}${id}`, detail: 'auto' as const }))];
}

/**
 * Reads every media image named in model input into a data URL. An image that can no longer
 * be read becomes a short note, so one deleted file never stops a conversation.
 *
 * @param input - Model input items.
 * @param cache - Data URLs already read in this run, by media file id.
 * @returns The input with image data in place of media names.
 */
export async function resolveAgentImages<T>(input: T[], cache = new Map<string, Promise<AgentUserContent>>()): Promise<T[]> {
	return Promise.all(input.map(async item => {
		const content = (item as { content?: unknown }).content;
		if (!Array.isArray(content) || !content.some(isMediaImage)) return item;
		return { ...item, content: await Promise.all(content.map(part => isMediaImage(part) ? cached(part.image.slice(MEDIA_IMAGE.length), cache) : part)) };
	}));
}

/** Whether a content part still names a media image. */
function isMediaImage(part: unknown): part is { image: string } {
	return (part as { type?: unknown })?.type === 'input_image' && String((part as { image?: unknown }).image).startsWith(MEDIA_IMAGE);
}

/** Reads one image once per run. */
function cached(id: string, cache: Map<string, Promise<AgentUserContent>>): Promise<AgentUserContent> {
	let part = cache.get(id);
	if (!part) cache.set(id, part = agentImagePart(id));
	return part;
}

/**
 * Reads a media image scaled for a model.
 *
 * @param id - Media file id.
 * @returns The image part, or a note when it cannot be read.
 */
async function agentImagePart(id: string): Promise<AgentUserContent> {
	const file = await app().media.file(id);
	const missing: AgentUserContent = { type: 'input_text', text: `(An attached image, ${file?.name ?? id}, can no longer be shown.)` };
	if (!file || !MODEL_IMAGE_TYPES.has(file.mimeType ?? '')) return missing;
	try {
		const image = await app().media.renderImage(file, { width: AGENT_IMAGE_WIDTH });
		if (!MODEL_IMAGE_TYPES.has(image.mimeType)) {
			image.stream.destroy();
			return missing;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of image.stream) chunks.push(Buffer.from(chunk));
		return { type: 'input_image', image: `data:${image.mimeType};base64,${Buffer.concat(chunks).toString('base64')}`, detail: 'auto' };
	} catch {
		return missing;
	}
}

/**
 * Reads the media file ids saved on a message's metadata.
 *
 * @param metadata - Saved message metadata.
 * @returns The ids, or undefined when the message has none.
 */
export function savedAgentImages(metadata: unknown): string[] | undefined {
	const images = (metadata as { images?: unknown } | null | undefined)?.images;
	return Array.isArray(images) && images.length && images.every(id => typeof id === 'string') ? images : undefined;
}
