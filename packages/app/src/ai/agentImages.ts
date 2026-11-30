import { app } from '../server/appContext';

/** Widest image an agent sees; larger images are scaled down to it and sent as WebP. */
export const AGENT_IMAGE_WIDTH = 1600;

/** Most images one message can carry. */
export const MAX_AGENT_IMAGES = 8;

/** Image types models read. SVG passes through the media renderer unchanged, so it is left out. */
const MODEL_IMAGE_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif']);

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
 * Builds the content of a user message: its text, then each attached media image as a data URL.
 *
 * @param text - Message text.
 * @param images - Media file ids.
 * @param cache - Data URLs already read in this run, by media file id.
 * @returns Plain text when nothing is attached, otherwise text and image parts.
 */
export async function agentUserContent(text: string, images: readonly string[] | undefined, cache = new Map<string, string>()): Promise<string | AgentUserContent[]> {
	if (!images?.length) return text;
	const parts: AgentUserContent[] = [{ type: 'input_text', text }];
	for (const id of images) {
		let url = cache.get(id);
		if (!url) {
			url = await agentImageDataUrl(id);
			cache.set(id, url);
		}
		parts.push({ type: 'input_image', image: url, detail: 'auto' });
	}
	return parts;
}

/**
 * Reads a media image scaled for a model.
 *
 * @param id - Media file id.
 * @returns A data URL of the image.
 */
async function agentImageDataUrl(id: string): Promise<string> {
	const file = await app().media.file(id);
	if (!file) throw new Error(`Attached image ${id} no longer exists.`);
	const image = await app().media.renderImage(file, { width: AGENT_IMAGE_WIDTH });
	if (!MODEL_IMAGE_TYPES.has(image.mimeType)) {
		image.stream.destroy();
		throw new Error(`${file.name ?? id} is not an image the AI can read.`);
	}
	const chunks: Buffer[] = [];
	for await (const chunk of image.stream) chunks.push(Buffer.from(chunk));
	return `data:${image.mimeType};base64,${Buffer.concat(chunks).toString('base64')}`;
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
