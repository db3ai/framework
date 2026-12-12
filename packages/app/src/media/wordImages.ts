import { posix } from 'node:path';
import type { Readable } from 'node:stream';
import { decodeXml, officeRelationships, readOfficeZip, xmlAttribute } from './officeZip';

/** Most pictures taken out of one Word document. */
export const WORD_IMAGE_LIMIT = 20;

/** Largest picture taken out of a Word document, in bytes. */
const WORD_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** Characters of surrounding text kept on each side of a picture. */
const CONTEXT_LENGTH = 160;

/** Picture types models and the media renderer read, by file extension. */
const WORD_IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** A picture in the body of a Word document, and where it sits. */
export interface WordImage {
	/** Its file name inside the document, such as `image1.png`. */
	name: string;
	/** Its type, such as `image/png`. */
	mimeType: string;
	/** Its alternative text (description or title), or empty. */
	alt: string;
	/** The document text just before it. */
	before: string;
	/** The document text just after it. */
	after: string;
}

/**
 * Takes the pictures out of a Word document (.docx), in the order they appear in its body, with
 * the text around each one so a reader knows where it sat. Each picture is streamed to `store`
 * straight from the zip; the body is read as a stream, holding only the text near a picture.
 * Pictures in headers and footers (such as logos) are left out, and a picture used twice is taken
 * once, at its first place.
 *
 * @param stream - The document's bytes.
 * @param store - Keeps one picture; called in order, one at a time.
 * @returns Pictures that were not taken: types models cannot read (such as EMF), oversized ones,
 *   and a count of those past {@link WORD_IMAGE_LIMIT}.
 */
export function wordImages(stream: Readable, store: (image: WordImage, bytes: Readable) => Promise<void>): Promise<string[]> {
	return readOfficeZip(stream, 'a Word document', async zip => {
		const relations = officeRelationships(await zip.text(zip.entry('word/_rels/document.xml.rels')));
		const found = await placedImages(await zip.open(zip.entry('word/document.xml')), relations);
		const skipped: string[] = [];
		let taken = 0;
		for (const [path, image] of found) {
			const entry = zip.entry(path);
			if (!entry) continue;
			if (!image.mimeType) skipped.push(`${image.name} (a type the AI cannot read)`);
			else if (entry.uncompressedSize > WORD_IMAGE_MAX_BYTES) skipped.push(`${image.name} (over ${WORD_IMAGE_MAX_BYTES / 1024 / 1024} MB)`);
			else if (taken === WORD_IMAGE_LIMIT) skipped.push(image.name);
			else { taken++; await store(image, await zip.open(entry)); }
		}
		return skipped;
	});
}

/**
 * Streams a document body and finds each picture with the text around it.
 *
 * @param body - `word/document.xml`.
 * @param relations - The body's relationship targets by id.
 * @returns Pictures by their path in the zip, in order of first appearance.
 */
async function placedImages(body: Readable, relations: Map<string, string>): Promise<Map<string, WordImage>> {
	const images = new Map<string, WordImage>();
	const waiting: WordImage[] = [];
	let recent = '';
	let alt = '';
	let inText = false;
	const addText = (text: string) => {
		recent = (recent + text).slice(-CONTEXT_LENGTH * 2);
		for (const image of waiting) image.after += text;
		while (waiting.length && waiting[0]!.after.length >= CONTEXT_LENGTH * 2) waiting.shift();
	};
	const addImage = (id: string) => {
		const target = relations.get(id);
		const description = alt;
		alt = '';
		if (!target) return;
		const path = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('word', target));
		if (images.has(path)) return;
		const name = posix.basename(path);
		const image: WordImage = { name, mimeType: WORD_IMAGE_TYPES[posix.extname(name).slice(1).toLowerCase()] ?? '', alt: description, before: recent, after: '' };
		images.set(path, image);
		waiting.push(image);
	};
	const decoder = new TextDecoder('utf-8');
	let buffer = '';
	try {
		for await (const chunk of body) {
			buffer += decoder.decode(chunk as Buffer, { stream: true });
			const end = buffer.lastIndexOf('>') + 1;
			for (const match of buffer.slice(0, end).matchAll(/<([^>]*)>|([^<]+)/g)) {
				if (match[2] !== undefined) { if (inText) addText(decodeXml(match[2])); continue; }
				const tag = match[1]!;
				const name = tag.match(/^\/?[\w:]+/)?.[0];
				if (name === 'w:t') inText = !tag.endsWith('/');
				else if (name === '/w:t') inText = false;
				else if (name === 'w:tab' || name === 'w:br') addText(' ');
				else if (name === '/w:p') addText('\n');
				else if (name === 'wp:docPr') alt = decodeXml(xmlAttribute(tag, 'descr') || xmlAttribute(tag, 'title'));
				else if (name === 'a:blip') addImage(xmlAttribute(tag, 'r:embed'));
				else if (name === 'v:imagedata') addImage(xmlAttribute(tag, 'r:id'));
			}
			buffer = buffer.slice(end);
		}
	} finally {
		body.destroy();
	}
	for (const image of images.values()) {
		image.before = tidy(image.before).slice(-CONTEXT_LENGTH).trimStart();
		image.after = tidy(image.after).slice(0, CONTEXT_LENGTH).trimEnd();
	}
	return images;
}

/** Collapses runs of spaces and line breaks for a short quote. */
function tidy(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}
