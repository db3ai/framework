import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../db/test/db';
import { MediaFile, MediaItem, MediaLibrary, MEDIA_UPLOAD_TYPES } from '@db3.ai/app/media';
import { App } from '../../server';

let database: GeneratedTestDatabase;
let root: string;
let app: App;

beforeAll(async () => {
	database = await createGeneratedTestDatabase('media_document_images');
	root = await mkdtemp(join(tmpdir(), 'media-document-images-'));
	app = new App({ db: database.db, storage: { default: 'local', disks: { local: { driver: 'local', root } } } });
	await app.db.install(MediaLibrary, MediaFile, MediaItem);
});

afterAll(async () => {
	await app?.close();
	await database?.destroy();
	if (root) await rm(root, { recursive: true, force: true });
});

/** Stores the fixture Word document: two body pictures (one used twice), an EMF chart and a header logo. */
async function storeDocument() {
	const library = await app.media.libraryFor({ scopeType: 'test.documents', scopeId: 'one' });
	return app.media.storeFile({ library, name: 'Quote.docx', mimeType: MEDIA_UPLOAD_TYPES.docx.mimeType, contents: await readFile(new URL('./fixtures/pictures.docx', import.meta.url)) });
}

describe('pictures inside Word documents', () => {
	it('takes body pictures out once, in order, with their alt text and surrounding text', async () => {
		const document = await storeDocument();
		const { images, skipped } = await app.media.documentImages(document);
		expect(images.map(image => ({ name: image.file.name, type: image.file.mimeType, source: image.file.source, alt: image.alt, before: image.before, after: image.after }))).toEqual([
			{ name: 'Quote 1.png', type: 'image/png', source: 'document-image', alt: 'Old kitchen', before: 'Kitchen refit quote The current kitchen & dining room:', after: 'Proposed layout below. A chart: Thanks, Ada' },
			{ name: 'Quote 2.jpeg', type: 'image/jpeg', source: 'document-image', alt: '', before: 'Kitchen refit quote The current kitchen & dining room: Proposed layout below.', after: 'A chart: Thanks, Ada' },
		]);
		expect(skipped).toEqual(['image3.emf (a type the AI cannot read)']);
		expect((await sharp(await app.media.readFile(images[0]!.file)).metadata()).width).toBe(40);
		expect(images[0]!.file.library.id).toBe(document.library.id);

		const again = await app.media.documentImages(document.id);
		expect(again.images.map(image => image.file.id)).toEqual(images.map(image => image.file.id));
		expect(await MediaFile.where('source', 'document-image').count()).toBe(2);
	});

	it('deletes the pictures with the document', async () => {
		const document = await storeDocument();
		const { images } = await app.media.documentImages(document);
		await app.media.deleteFile(document);
		for (const image of images) expect(await MediaFile.find(image.file.id)).toBeNull();
	});

	it('keeps one set of pictures when two requests read a document first at once', async () => {
		const document = await storeDocument();
		const before = await MediaFile.where('source', 'document-image').count();
		const [first, second] = await Promise.all([app.media.documentImages(document.id), app.media.documentImages(document.id)]);
		expect(second.images.map(image => image.file.id)).toEqual(first.images.map(image => image.file.id));
		expect(await MediaFile.where('source', 'document-image').count()).toBe(before + 2);
	});

	it('finds none in other files', async () => {
		const library = await app.media.libraryFor({ scopeType: 'test.documents', scopeId: 'one' });
		const text = await app.media.storeFile({ library, name: 'a.txt', mimeType: 'text/plain', contents: 'hi' });
		expect(await app.media.documentImages(text)).toEqual({ images: [], skipped: [] });
	});
});
