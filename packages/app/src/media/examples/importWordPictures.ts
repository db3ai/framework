import type { MediaItem } from '@db3.ai/app/media';
import { app } from '@db3.ai/app/server';

/**
 * Puts the pictures of an uploaded Word document into a media folder, such as a blog importer
 * turning a post written in Word into page images. Each picture keeps its alt text and the
 * text around it, so the importer can place it beside the right paragraph.
 *
 * @param documentId - Media file id of a stored .docx.
 * @returns The folder items, in document order, with where each picture sat.
 */
export async function importWordPictures(documentId: string): Promise<Array<{ item: MediaItem; alt: string; after: string }>> {
	const document = await app().media.file(documentId);
	if (!document) throw new Error('That document no longer exists.');
	const { images, skipped } = await app().media.documentImages(document);
	if (skipped.length) app().log.info({ documentId, skipped }, 'Some pictures in the document were left out.');
	const placed: Array<{ item: MediaItem; alt: string; after: string }> = [];
	for (const image of images) {
		const item = await app().media.attachFile({ library: String(document.library.id), file: image.file, folderPath: '/Imported pictures', meta: { alt: image.alt } });
		placed.push({ item, alt: image.alt, after: image.before });
	}
	return placed;
}
