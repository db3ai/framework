import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { ActiveRecord } from '../db';
import { mimeTypeFromPath } from '../storage/mimeTypeFromPath';
import { normalizeStoragePath } from '../storage/path';
import type { Storage, StorageByteRange, StorageContents, StorageDisk, StorageVisibility } from '../storage';
import { MEDIA_FILE_VISIBILITY, MEDIA_ITEM_TYPE, MEDIA_LIBRARY_DEFAULT_KEY } from './constants';
import type { MediaOptions } from './contracts';
import { ImageReconstructionError, ImageVariantRenderer, SharpImageProcessor, type ImageProcessor, type ImageVariant, type ImageVariantOptions } from './image';
import { MediaFile } from './MediaFile';
import { MediaItem } from './MediaItem';
import { MediaLibrary } from './MediaLibrary';
import { checkMediaPlacement, mediaFolderPath, MediaItemUnavailableError, MediaPathConflictError, MediaPlacementError } from './placement';
import type { MediaAttachFileInput, MediaDocumentImages, MediaFolderInput, MediaLibraryInput, MediaLibraryScope, MediaStoreFileInput, MediaStoreFileStreamInput, MediaStoreItemVersionInput, MediaStoreReconstructedVisibleImageStreamInput, MediaStoredItemVersion, MediaStoredVisibleFile, MediaStoreUploadInput, MediaStoreVersionInput, MediaStoreVisibleFileInput, MediaStoreVisibleFileStreamInput } from './types';
import { delimitedRows, xlsxRows, type MediaRows, type MediaRowsInput } from './rows';
import { wordImages } from './wordImages';
import { checkedUploadStream, mediaUploadType, MEDIA_UPLOAD_TYPES, MediaUploadError, ResumableUploads } from './upload';

type MediaFileWriter = (
	disk: StorageDisk,
	path: string,
	mimeType: string,
	visibility: StorageVisibility,
) => Promise<void>;

const MEDIA_ITEM_NAME_CONFLICT_RETRIES = 10;
const RECONSTRUCTIBLE_IMAGE_MIME_TYPES = new Set([
	'image/avif',
	'image/gif',
	'image/jpeg',
	'image/png',
	'image/webp',
]);

/**
 * Framework service for managed media libraries, files, and browser items.
 *
 * Storage remains responsible for bytes. This manager records file metadata,
 * scopes files through media libraries, and creates optional folder-tree rows
 * for media browser UIs.
 */
export class MediaManager {
	readonly #imageProcessor: ImageProcessor;
	readonly #imageVariants: ImageVariantRenderer;
	readonly #uploads: MediaOptions['uploads'];
	#resumableUploads?: ResumableUploads;

	/**
	 * Creates a media manager backed by the application storage service.
	 *
	 * @param storage - Storage manager used to write and read file bytes.
	 * @param options - Media rendering and derived-file cache configuration.
	 * @param imageProcessor - Concrete image processing engine.
	 */
	constructor(
		private readonly storage: Storage,
		options: MediaOptions = {},
		imageProcessor: ImageProcessor = new SharpImageProcessor(),
	) {
		this.#imageProcessor = imageProcessor;
		this.#imageVariants = new ImageVariantRenderer(storage, options.images, imageProcessor);
		this.#uploads = options.uploads;
	}

	/**
	 * Unfinished uploads that arrive in parts. Upload routes use it to take large files over
	 * several requests that can resume after a dropped connection; finished files still go
	 * through {@link storeUpload}. Configured by `media.uploads`.
	 */
	get resumableUploads(): ResumableUploads {
		this.#resumableUploads ??= new ResumableUploads(this.#uploads?.directory ?? join(tmpdir(), 'db3-uploads'), this.#uploads?.lifetimeMs);
		return this.#resumableUploads;
	}

	/**
	 * Finds or creates the media library for an application-owned scope.
	 * Concurrent creators reuse the winning row without overwriting its defaults.
	 *
	 * @param input - Scope identity and defaults for a new library.
	 * @returns Existing or newly-created media library.
	 *
	 * @example
	 * const library = await app.media.libraryFor({
	 * 	scopeType: 'app.website',
	 * 	scopeId: website.id,
	 * 	key: 'default',
	 * 	name: 'Website media',
	 * });
	 */
	async libraryFor(input: MediaLibraryScope): Promise<MediaLibrary> {
		const scopeType = requiredString(input.scopeType, 'Media library scopeType is required.');
		const scopeId = requiredString(input.scopeId, 'Media library scopeId is required.');
		const key = normalizeLibraryKey(input.key);
		const existing = await MediaLibrary
			.where({
				scopeType,
				scopeId,
				key,
			})
			.first();

		if (existing) return existing;

		const library = MediaLibrary.create({
			scopeType,
			scopeId,
			key,
			name: input.name || defaultLibraryName(scopeType, key),
			defaultDisk: input.defaultDisk ?? null,
			pathPrefix: input.pathPrefix ?? null,
			meta: input.meta ?? null,
		});

		try {
			await library.save();
			return library;
		} catch (error) {
			if (!isUniqueConstraintError(error) && !isRetriableTransactionConflict(error)) throw error;
			const raced = await MediaLibrary.where({ scopeType, scopeId, key }).first();
			if (!raced) throw error;
			return raced;
		}
	}

	/**
	 * Loads one media library by id.
	 *
	 * @param id - Media library ULID.
	 * @returns Media library row or null.
	 */
	library(id: string): Promise<MediaLibrary | null> {
		return MediaLibrary.find(id);
	}

	/**
	 * Loads one available managed file by id.
	 *
	 * @param id - Managed file ULID.
	 * @returns Managed file row or null if missing or awaiting deletion.
	 */
	async file(id: string): Promise<MediaFile | null> {
		const file = await MediaFile.find(id);
		return file?.retiredAt ? null : file;
	}

	/**
	 * Writes bytes to storage and records a managed file row.
	 *
	 * The file is not visible in the media browser until `attachFile()` creates a
	 * `MediaItem` that points to it.
	 *
	 * @param input - File contents, library, storage options, and metadata.
	 * @returns Managed file row.
	 */
	async storeFile(input: MediaStoreFileInput): Promise<MediaFile> {
		return this.#storeFile(
			input,
			input.size ?? storageContentsByteLength(input.contents),
			(disk, path, mimeType, visibility) => disk.put(path, input.contents, {
				mimeType,
				visibility,
			}),
		);
	}

	/**
	 * Streams bytes to storage and records a managed file row.
	 *
	 * This is the preferred media finalization path for resumable uploads because
	 * completed temporary files do not need to be buffered in application memory.
	 *
	 * @param input - File stream, library, storage options, and metadata.
	 * @returns Managed file row.
	 */
	async storeFileStream(input: MediaStoreFileStreamInput): Promise<MediaFile> {
		return this.#storeFile(
			input,
			input.size ?? null,
			(disk, path, mimeType, visibility) => disk.writeStream(path, input.stream, {
				mimeType,
				visibility,
			}),
		);
	}

	/**
	 * Reads managed file bytes from the storage disk recorded on the file row.
	 *
	 * @param fileOrId - Managed file row or id.
	 * @returns Stored file bytes.
	 */
	async readFile(fileOrId: MediaFile | string): Promise<Buffer> {
		const file = await this.#resolveFile(fileOrId);
		const diskName = requiredString(file.disk, 'Managed file disk is required.');
		const path = requiredString(file.path, 'Managed file path is required.');

		return this.storage.disk(diskName).get(path);
	}

	/**
	 * Opens a managed file as a storage-backed readable stream, or only `range` of it.
	 *
	 * @param fileOrId - Managed file row or ULID.
	 * @param range - First and last byte, both included, such as the part of a video a browser seeks to.
	 * @returns Stream containing the stored file bytes.
	 */
	async readFileStream(fileOrId: MediaFile | string, range?: StorageByteRange): Promise<Readable> {
		const file = await this.#resolveFile(fileOrId);
		const diskName = requiredString(file.disk, 'Managed file disk is required.');
		const path = requiredString(file.path, 'Managed file path is required.');

		return this.storage.disk(diskName).readStream(path, range);
	}

	/**
	 * Reads some rows of a CSV, TSV or Excel (.xlsx) file, streaming it and stopping once they
	 * are found, so any part of a large spreadsheet can be read without loading it.
	 *
	 * @param fileOrId - Managed file row or ULID.
	 * @param input - Sheet, first row and row count.
	 * @returns The rows, the workbook's sheet names and whether more rows follow.
	 */
	async readRows(fileOrId: MediaFile | string, input: MediaRowsInput): Promise<MediaRows> {
		const file = await this.#resolveFile(fileOrId);
		const delimiter = { 'text/csv': ',', 'text/tab-separated-values': '\t' }[file.mimeType ?? ''];
		if (delimiter) return delimitedRows(await this.readFileStream(file), delimiter, input);
		if (file.mimeType === MEDIA_UPLOAD_TYPES.xlsx.mimeType) return xlsxRows(await this.readFileStream(file), input);
		throw new Error(`${file.name ?? file.id} is not a CSV, TSV or Excel workbook.`);
	}

	/**
	 * The pictures inside a Word document (.docx), each stored as a media file of its own in the
	 * document's library, with its alternative text and the text around it. They are taken out the
	 * first time, streamed from the document to storage, and remembered in the document's
	 * `meta.documentImages`; deleting the document deletes them. Other files have none.
	 *
	 * @param fileOrId - Managed file row or ULID.
	 * @returns The pictures in document order, and any left out.
	 *
	 * @example
	 * const { images } = await app.media.documentImages(wordFile);
	 * for (const image of images) console.log(image.file.id, image.alt, `after "${image.before}"`);
	 */
	async documentImages(fileOrId: MediaFile | string): Promise<MediaDocumentImages> {
		// Read the row afresh: a copy loaded before the pictures were taken out would take them out again.
		const file = await this.#resolveFile(typeof fileOrId === 'string' ? fileOrId : String(fileOrId.id));
		if (file.mimeType !== MEDIA_UPLOAD_TYPES.docx.mimeType) return { images: [], skipped: [] };
		const saved = savedDocumentImages(file.meta);
		if (saved) {
			const files = new Map((await Promise.all(saved.images.map(image => MediaFile.find(image.id)))).flatMap(found => found?.id ? [[found.id, found] as const] : []));
			return { images: saved.images.flatMap(({ id, ...place }) => { const found = files.get(id); return found ? [{ file: found, ...place }] : []; }), skipped: saved.skipped };
		}
		const images: MediaDocumentImages['images'] = [];
		const base = (file.name ?? 'document').replace(/\.docx$/i, '');
		const skipped = await wordImages(await this.readFileStream(file), async (image, stream) => {
			const stored = await this.storeFileStream({
				library: String(file.library.id),
				disk: file.disk,
				stream,
				name: `${base} ${images.length + 1}${image.name.slice(image.name.lastIndexOf('.'))}`,
				mimeType: image.mimeType,
				source: 'document-image',
				meta: { document: file.id },
			});
			images.push({ file: stored, alt: image.alt, before: image.before, after: image.after });
		});
		// Publish only if no other request took the pictures out meanwhile: a conditional update, so
		// two first reads of one document never both keep pictures the document would not delete.
		const fresh = await this.#resolveFile(String(file.id));
		const meta = { ...fresh.meta, documentImages: { images: images.map(({ file: image, ...place }) => ({ id: image.id, ...place })), skipped } };
		const published = await MediaFile.query().where('id', String(file.id)).whereRaw('(meta_json IS NULL OR meta_json NOT LIKE ?)', ['%"documentImages"%']).toKnex().update({ meta_json: JSON.stringify(meta) });
		if (published) return { images, skipped };
		for (const image of images) await this.deleteFile(image.file);
		return this.documentImages(String(file.id));
	}

	/**
	 * Renders a responsive managed image into the configured disposable cache.
	 *
	 * @param fileOrId - Managed image row or ULID.
	 * @param options - Requested responsive image dimensions.
	 * @returns Rendered image stream and cache metadata.
	 *
	 * @example
	 * const image = await app.media.renderImage(imageId, {
	 * 	width: 640,
	 * });
	 */
	async renderImage(fileOrId: MediaFile | string, options: ImageVariantOptions): Promise<ImageVariant> {
		const file = await this.#resolveFile(fileOrId);

		return this.#imageVariants.render(file, options);
	}

	/**
	 * Permanently deletes a managed file, its browser placements, and stored bytes.
	 *
	 * Browser item rows are removed through their database foreign key to the
	 * managed file. Disposable responsive-image variants are cleared before the
	 * durable source bytes and database record are removed. Pictures taken out of
	 * a Word document by `documentImages()` are deleted with it.
	 *
	 * @param fileOrId - Managed file row or ULID to permanently delete.
	 */
	async deleteFile(fileOrId: MediaFile | string): Promise<void> {
		await this.#removeFile(await this.#resolveFile(fileOrId));
	}

	/** Removes a managed object, its derived cache and its row, retaining the row if storage fails. */
	async #removeFile(file: MediaFile): Promise<void> {
		const diskName = requiredString(file.disk, 'Managed file disk is required.');
		const path = requiredString(file.path, 'Managed file path is required.');
		const disk = this.storage.disk(diskName);

		// The row as saved: a copy loaded before documentImages() ran would not list the pictures.
		for (const image of savedDocumentImages((await MediaFile.find(String(file.id)))?.meta)?.images ?? []) {
			const picture = await MediaFile.find(image.id);
			if (picture) await this.deleteFile(picture);
		}
		await this.#imageVariants.deleteCachedVariants(file);
		await disk.delete(path);
		await file.delete();
	}

	/**
	 * Finds or creates the root browser item for a library, including concurrent writers.
	 *
	 * @param libraryOrId - Media library row or id.
	 * @returns Root browser item for the library.
	 */
	async rootFor(libraryOrId: MediaLibraryInput): Promise<MediaItem> {
		const library = await this.#resolveLibrary(libraryOrId);
		const existing = await MediaItem
			.where('library', library)
			.where('type', MEDIA_ITEM_TYPE.root)
			.first();

		if (existing) return existing;

		const root = MediaItem.create({
			library,
			type: MEDIA_ITEM_TYPE.root,
			root: null,
			parent: null,
			file: null,
			name: 'Root',
			path: '/',
			meta: null,
		});

		try {
			await root.save();
			return root;
		} catch (error) {
			if (!isUniqueConstraintError(error) && !isRetriableTransactionConflict(error)) throw error;
			const raced = await MediaItem.where({ library, path: '/', type: MEDIA_ITEM_TYPE.root }).first();
			if (!raced) throw error;
			return raced;
		}
	}

	/**
	 * Finds or creates a slash-prefixed browser folder path. Concurrent creators
	 * reuse the winning directory without replacing its metadata.
	 *
	 * @param input - Library and folder path to ensure.
	 * @returns Folder item for the requested path, or the root for `/`.
	 */
	async ensureFolder(input: MediaFolderInput): Promise<MediaItem> {
		const library = await this.#resolveLibrary(input.library);
		const path = mediaFolderPath(input.path);

		if (path === '/') return this.rootFor(library);

		const existing = await MediaItem
			.where({
				library,
				path,
			})
			.first();

		if (existing) return requireDirectory(existing);

		const root = await this.rootFor(library);
		const segments = pathSegments(path);
		let parent = root;
		let currentPath = '';

		for (const segment of segments) {
			currentPath = joinMediaPath(currentPath || '/', segment);

			let folder = await MediaItem
				.where({
					library,
					path: currentPath,
				})
				.first();

			if (!folder) {
				folder = MediaItem.create({
					library,
					type: MEDIA_ITEM_TYPE.directory,
					root,
					parent,
					file: null,
					name: segment,
					path: currentPath,
					meta: currentPath === path ? input.meta ?? null : null,
				});
				try {
					await folder.save();
				} catch (error) {
					if (!isUniqueConstraintError(error) && !isRetriableTransactionConflict(error)) throw error;
				const raced = await MediaItem.where({ library, path: currentPath }).first();
					if (!raced) throw error;
					folder = raced;
				}
			}

			parent = requireDirectory(folder);
		}

		return parent;
	}

	/**
	 * Places an existing managed file into the browser tree.
	 *
	 * @param input - File, target library, folder path, and optional item metadata.
	 * @returns Browser item pointing at the managed file.
	 */
	async attachFile(input: MediaAttachFileInput): Promise<MediaItem> {
		const library = await this.#resolveLibrary(input.library);
		const file = await this.#resolveFile(input.file);
		if (!library.id || file.library.id !== library.id) {
			throw new Error('Media file does not belong to the target library.');
		}
		if (file.retiredAt) throw new MediaPlacementError('Media file is unavailable.');
		const folderPath = mediaFolderPath(input.folderPath || '/');
		const requestedName = normalizeFileName(input.name?.trim() || file.name, file.mimeType);
		checkMediaPlacement(requestedName, joinMediaPath(folderPath, requestedName));
		const parent = await this.ensureFolder({
			library,
			path: folderPath,
		});
		const root = await this.rootFor(library);
		const existingItems = await MediaItem
			.where({
				library,
				parent,
			})
			.all();
		const existingPaths = new Set(existingItems.flatMap(item => item.path ? [item.path] : []));
		let sequence = 1;
		let conflictRetries = 0;

		while (conflictRetries <= MEDIA_ITEM_NAME_CONFLICT_RETRIES) {
			const name = numberedMediaItemName(requestedName, sequence);
			const path = joinMediaPath(parent.path || '/', name);
			checkMediaPlacement(name, path);

			sequence += 1;

			if (existingPaths.has(path)) continue;

			const item = MediaItem.create({
				library,
				type: MEDIA_ITEM_TYPE.file,
				root,
				parent,
				file,
				name,
				path,
				meta: input.meta ?? null,
			});

			try {
				await item.save();
				return item;
			} catch (error) {
				const uniqueConflict = isUniqueConstraintError(error);

				if (!uniqueConflict && !isRetriableTransactionConflict(error)) throw error;

				const conflictingItem = await MediaItem
					.where({
						library,
						path,
					})
					.first();

				if (uniqueConflict && !conflictingItem) throw error;

				existingPaths.add(path);
				conflictRetries += 1;
			}
		}

		throw new Error(`Unable to allocate a unique media item name for "${requestedName}".`);
	}

	/** Lists roots, folders and available file placements in an authorized library. */
	async items(libraryOrId: MediaLibraryInput): Promise<MediaItem[]> {
		const library = await this.#resolveLibrary(libraryOrId);
		const items = await MediaItem.where('library', library).orderBy('path', 'asc').all();
		const ids = items.flatMap(item => item.file ? [item.file.stringIdOrFail()] : []);
		if (!ids.length) return items;
		const files = await MediaFile.where('library', library).whereIn('id', ids).all();
		const available = new Set(files.filter(file => !file.retiredAt).map(file => file.id));
		return items.filter(item => !item.file || available.has(item.file.stringIdOrFail()));
	}

	/**
	 * Writes bytes to storage and creates a browser item for the file.
	 *
	 * @param input - File storage input plus optional browser placement.
	 * @returns Stored file and browser item rows.
	 */
	async storeVisibleFile(input: MediaStoreVisibleFileInput): Promise<MediaStoredVisibleFile> {
		const library = await this.#resolveLibrary(input.library);
		const file = await this.storeFile({
			...input,
			library,
		});
		const item = await this.attachFile({
			library,
			file,
			folderPath: input.folderPath || '/',
			name: input.itemName || file.name,
			meta: input.itemMeta ?? null,
		});

		return {
			library,
			file,
			item,
		};
	}

	/**
	 * Streams bytes to storage and creates a browser item for the file.
	 *
	 * @param input - File stream and storage input plus optional browser placement.
	 * @returns Stored file and browser item rows.
	 */
	async storeVisibleFileStream(input: MediaStoreVisibleFileStreamInput): Promise<MediaStoredVisibleFile> {
		if (input.uploadId) return this.#placeResumedStream(input, input.uploadId);
		const library = await this.#resolveLibrary(input.library);
		const file = await this.storeFileStream({
			...input,
			library,
		});
		const item = await this.attachFile({
			library,
			file,
			folderPath: input.folderPath || '/',
			name: input.itemName || file.name,
			meta: input.itemMeta ?? null,
		});

		return {
			library,
			file,
			item,
		};
	}

	/**
	 * Fully decodes and reconstructs an untrusted image before durable storage.
	 *
	 * The processor emits new canonical bytes without source metadata or trailing
	 * payloads. The complete image is written before publishing its placement.
	 * If that SQL operation rolls back, the generated object is removed.
	 *
	 * @param input - Untrusted image stream and browser placement metadata.
	 * @returns Stored reconstructed file and browser item rows.
	 */
	async storeReconstructedVisibleImageStream(
		input: MediaStoreReconstructedVisibleImageStreamInput,
	): Promise<MediaStoredVisibleFile> {
		const mimeType = reconstructibleImageMimeType(input.mimeType);
		const source = input.stream;
		const reconstructed = this.#imageProcessor.reconstruct({
			sourceMimeType: mimeType,
			outputMimeType: mimeType,
		});
		let processorError: Error | null = null;
		let sourceError: Error | null = null;

		source.once('error', error => {
			sourceError = asError(error);
			reconstructed.destroy(sourceError);
		});
		reconstructed.once('error', error => {
			processorError = asError(error);
		});
		source.pipe(reconstructed);

		try {
			return await this.#placeReconstructedStream({
				...input,
				mimeType,
				size: null,
				stream: reconstructed,
			});
		} catch (error) {
			if (sourceError) throw sourceError;

			if (processorError) {
				throw new ImageReconstructionError(
					'The image could not be completely decoded and reconstructed.',
					{
						cause: processorError,
					},
				);
			}

			throw error;
		} finally {
			source.unpipe(reconstructed);
			source.destroy();
			reconstructed.destroy();
		}
	}

	/** Places a staged image, then cleans up a refused placement after its SQL transaction ends. */
	async #placeReconstructedStream(input: MediaStoreVisibleFileStreamInput): Promise<MediaStoredVisibleFile> {
		if (input.uploadId) return this.#placeResumedStream(input, input.uploadId);
		const library = await this.#resolveLibrary(input.library);
		const file = await this.storeFileStream({ ...input, library });
		const database = MediaItem.getDb();
		let commitAttempted = false;
		try {
			// Competing uploads share one naming lock, and a rejected file placement rolls back any new folders.
			const item = await database.transaction(transaction => ActiveRecord.withDb(transaction, async () => {
				const locked = await this.#lockMediaLibrary(library);
				const placement = await this.attachFile({
					library: locked, file, folderPath: input.folderPath, name: input.itemName, meta: input.itemMeta,
				});
				commitAttempted = true;
				return placement;
			}));
			return { library, file, item: item.setDb(database) };
		} catch (error) {
			// A lost commit acknowledgement can still belong to a valid published item.
			if (commitAttempted) throw error;
			try {
				if (input.path) await file.delete();
				else await this.deleteFile(file);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'Could not publish or remove the reconstructed media file.');
			}
			throw error;
		}
	}

	/** Allocates one numbered browser placement and commits its receipt with the file association. */
	async #placeResumedStream(input: MediaStoreVisibleFileStreamInput, uploadId: string): Promise<MediaStoredVisibleFile> {
		if (!/^[0-9a-f]{32}$/.test(uploadId) || input.path) throw new Error('Invalid managed upload receipt.');
		const library = await this.#resolveLibrary(input.library);
		const key = createHash('sha256').update(`db3-resumable-upload-v1\0${library.id}\0${uploadId}`).digest('hex');
		const folderPath = mediaFolderPath(input.folderPath || '/');
		const path = joinMediaPath(folderPath, normalizeFileName(input.itemName?.trim() || input.name, input.mimeType));
		const existing = await this.#recoverUpload(library, key, path);
		if (existing) {
			input.stream.destroy();
			return existing;
		}
		const file = await this.storeFileStream({ ...input, library });
		const database = MediaLibrary.getDb();
		const saved = await this.#publishStagedVersion(library, file, async locked => {
			const existing = await this.#recoverUpload(locked, key, path);
			if (existing) return existing;
			const item = await this.attachFile({ library: locked, file, folderPath, name: input.itemName, meta: input.itemMeta });
			file.meta = { ...file.meta, uploadReceipt: { key, path } };
			const projection = await this.#associateVersion(locked, item, file);
			return { library, file, item: projection };
		});
		if (saved.file.id !== file.id) await this.deleteFile(file);
		return { library, file: saved.file.setDb(database), item: saved.item.setDb(database) };
	}

	/** Reopens the exact file version recorded by a scoped upload, including numbered placements. */
	async #recoverUpload(library: MediaLibrary, key: string, path: string): Promise<MediaStoredVisibleFile | null> {
		const row = await MediaFile.where({ library }).toKnex()
			.whereJsonSupersetOf('meta_json', { uploadReceipt: { key } }).first();
		if (!row) return null;
		const file = MediaFile.fromDb(row, MediaFile.getDb());
		if (file.retiredAt || !file.item) return null;
		const recorded = file.meta?.uploadReceipt as { path?: string } | undefined;
		if (recorded?.path !== path) throw new Error('The upload receipt belongs to another path.');
		const item = await MediaItem.where({ library, id: file.item, type: MEDIA_ITEM_TYPE.file }).first();
		return item ? { library, item, file } : null;
	}

	/**
	 * Stores a file someone uploaded, streaming it to storage. This is the one way untrusted
	 * uploads enter media: the name's extension must be one of `types`, the first bytes must
	 * match that kind, the file may not exceed `maxBytes`, text must be UTF-8, and images are
	 * decoded and written again. The stored MIME type comes from the kind, never from the sender.
	 *
	 * @param input - The upload stream, its name, the accepted kinds and where it goes.
	 * @returns Stored file and browser item rows.
	 * @throws MediaUploadError with a message for the uploader when the file is refused.
	 */
	async storeUpload(input: MediaStoreUploadInput): Promise<MediaStoredVisibleFile> {
		const name = input.name.replace(/[\\/\x00-\x1f]/g, '').trim().slice(0, 160);
		const type = mediaUploadType(name, input.types);
		if (!type) {
			input.stream.destroy();
			throw new MediaUploadError(`Attach a ${[...new Set(input.types.map(item => MEDIA_UPLOAD_TYPES[item].label))].join(', ')} file.`);
		}
		const stream = await checkedUploadStream(input.stream, type, input.maxBytes, name);
		/** Storage wraps stream failures in its own errors; the check's own reason is the one to give. */
		let refused: MediaUploadError | null = null;
		stream.once('error', error => { if (error instanceof MediaUploadError) refused = error; });
		const placement = { library: input.library, name, source: input.source ?? 'upload', folderPath: input.folderPath ?? '/', meta: input.meta ?? null, uploadId: input.uploadId };
		try {
			return type.image
				? await this.storeReconstructedVisibleImageStream({ ...placement, stream, mimeType: type.mimeType })
				: await this.storeVisibleFileStream({ ...placement, stream, mimeType: type.mimeType });
		} catch (error) {
			if (refused) throw refused;
			if (error instanceof ImageReconstructionError) throw new MediaUploadError(`${name} could not be read as a ${type.label} image.`, { cause: error });
			throw error;
		}
	}

	/**
	 * Stores new bytes for a browser file, keeping the earlier versions. The item keeps its id
	 * and path and points at the new file, so links to the item show the latest version and
	 * links to a version's file id keep showing that version.
	 *
	 * Concurrent writes keep both revisions. If the item is retired during the
	 * upload, the edit is refused even when another item has taken its path.
	 *
	 * @param input - The file item, the new bytes and their details.
	 * @returns The library, the new version and the item.
	 *
	 * @example
	 * const { file } = await app.media.storeVersion({ item, stream: Readable.from(markdown) });
	 */
	async storeVersion(input: MediaStoreVersionInput): Promise<MediaStoredVisibleFile> {
		const id = typeof input.item === 'string' ? input.item : input.item.id;
		if (!id) throw new MediaItemUnavailableError('The media item is unavailable.');
		const query = MediaItem.where({ id, type: MEDIA_ITEM_TYPE.file });
		if (input.item instanceof MediaItem) query.where('library', input.item.library.stringIdOrFail());
		const item = await query.first();
		if (!item?.file?.id) throw new MediaItemUnavailableError('The media item is unavailable.');
		const library = await this.#resolveLibrary(item.library.stringIdOrFail());
		const previous = await this.#versionHead(library, item);
		const file = await this.storeFileStream({
			library,
			stream: input.stream,
			name: input.name ?? previous.name,
			mimeType: input.mimeType ?? previous.mimeType,
			source: input.source ?? previous.source,
			meta: input.meta ?? null,
		});
		const database = MediaLibrary.getDb();
		const saved = await this.#publishStagedVersion(library, file, async locked => {
			const current = await MediaItem.where({ library: locked, id, type: MEDIA_ITEM_TYPE.file }).forUpdate().first();
			if (!current) throw new MediaItemUnavailableError('The media item is unavailable.');
			await this.#advanceVersionHead(locked, current, file);
			return this.#associateVersion(locked, current, file);
		});
		return { library, item: saved.setDb(database), file: file.setDb(database) };
	}

	/**
	 * Publishes an immutable version at an exact browser path.
	 * Storage completes before the short SQL transaction. A library row lock
	 * prevents concurrent initial writes from allocating separate item IDs.
	 * The version receipt, association and current pointer commit together.
	 */
	async storeItemVersion(input: MediaStoreItemVersionInput): Promise<MediaStoredItemVersion> {
		const { receipt, path: browserPath, ...fileInput } = input;
		const library = await this.#resolveLibrary(fileInput.library);
		const { path, name, folder } = this.#versionTarget(browserPath);
		if (receipt) {
			const existing = await this.recoverItemVersion(library, receipt, path);
			if (existing) {
				input.stream.destroy();
				return existing;
			}
		}
		const file = await this.storeFileStream({ ...fileInput, library, name });
		const database = MediaLibrary.getDb();
		const saved = await this.#publishStagedVersion(library, file, async locked => {
			if (receipt) {
				const existing = await this.recoverItemVersion(locked, receipt, path);
				if (existing) return existing;
			}
			const current = await MediaItem.where({ library: locked, path }).forUpdate().first();
			if (current && (current.type !== MEDIA_ITEM_TYPE.file || !current.file?.id)) {
				throw new MediaPathConflictError('The version path belongs to a folder.');
			}
			const created = current === null;
			let item = current;
			if (item) {
				await this.#advanceVersionHead(locked, item, file);
			} else {
				const root = await this.rootFor(locked);
				const parent = await this.ensureFolder({ library: locked, path: folder });
				if (parent.type !== MEDIA_ITEM_TYPE.directory && parent.type !== MEDIA_ITEM_TYPE.root) {
					throw new MediaPathConflictError('The version parent is not a folder.');
				}
				item = await MediaItem.create({
					library: locked, type: MEDIA_ITEM_TYPE.file, root, parent, file, name, path, meta: null,
				}).save();
			}
			if (receipt) file.meta = { ...file.meta, versionWrite: { key: receipt, path, created } };
			const projection = await this.#associateVersion(locked, item, file);
			return { library, item: projection, file, created, recovered: false };
		});
		// The committed receipt belongs to a different object. This staged file
		// was never attached and can be cleaned safely after releasing SQL locks.
		if (saved.recovered) await this.deleteFile(file);
		return { ...saved, library, item: saved.item.setDb(database), file: saved.file.setDb(database) };
	}

	/** Commits a staged version or cleans up its object after a definite rollback. */
	async #publishStagedVersion<T>(library: MediaLibrary, file: MediaFile, publish: (locked: MediaLibrary) => Promise<T>): Promise<T> {
		const database = MediaLibrary.getDb();
		let commitAttempted = false;
		try {
			// Share the lock with retirement and path allocation. History, head and receipt must commit together.
			return await database.transaction(transaction => ActiveRecord.withDb(transaction, async () => {
				const result = await publish(await this.#lockMediaLibrary(library));
				commitAttempted = true;
				return result;
			}));
		} catch (error) {
			// A missing acknowledgement can belong to a committed revision.
			if (commitAttempted) throw error;
			try {
				await this.deleteFile(file);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], 'Could not remove a refused media revision.');
			}
			throw error;
		}
	}

	/** Reads a live head in the authorized library and locks it while advancing a version. */
	async #versionHead(library: MediaLibrary, item: MediaItem, lock = false): Promise<MediaFile> {
		const id = item.file?.id;
		if (!id) throw new MediaItemUnavailableError('The current media version is unavailable.');
		const query = MediaFile.where({ library, id }).whereNull('retiredAt');
		const file = await (lock ? query.forUpdate() : query).first();
		if (!file) throw new MediaItemUnavailableError('The current media version is unavailable.');
		return file;
	}

	/** Retains the current file as history and changes the pointer under the caller's library lock. */
	async #advanceVersionHead(library: MediaLibrary, item: MediaItem, file: MediaFile): Promise<void> {
		const previous = await this.#versionHead(library, item, true);
		if (!previous.item) await MediaFile.where({ library, id: previous.id }).patch({ item: item.id });
		await MediaItem.where({ library, id: item.id }).patch({ file: file.id, updatedAt: new Date() });
	}

	/** Records the version association and reads the resulting item inside the caller's transaction. */
	async #associateVersion(library: MediaLibrary, item: MediaItem, file: MediaFile): Promise<MediaItem> {
		await MediaFile.where({ library, id: file.id }).patch({ item: item.id, meta: file.meta });
		file.item = item.id;
		const projection = await MediaItem.where({ library, id: item.id }).first();
		if (!projection) throw new MediaItemUnavailableError('The published media item is unavailable.');
		return projection;
	}

	/** Recovers the exact committed revision for a scoped operation without reopening its input or its disk. */
	async recoverItemVersion(library: MediaLibrary, receipt: string, expectedPath: string): Promise<MediaStoredItemVersion | null> {
		if (!/^[a-f0-9]{64}$/.test(receipt)) throw new Error('Invalid version receipt.');
		const row = await MediaFile.where({ library }).toKnex()
			.whereJsonSupersetOf('meta_json', { versionWrite: { key: receipt } }).first();
		if (!row) return null;
		const file = MediaFile.fromDb(row, MediaFile.getDb());
		if (file.retiredAt) return null;
		const recorded = file.meta?.versionWrite as { path?: string; created?: boolean } | undefined;
		if (recorded?.path !== this.#versionTarget(expectedPath).path || typeof recorded.created !== 'boolean') {
			throw new Error('The version receipt belongs to another path.');
		}
		const item = await MediaItem.where({ library, id: file.item, path: recorded.path, type: MEDIA_ITEM_TYPE.file }).first();
		return item ? { library, item, file, created: recorded.created, recovered: true } : null;
	}

	/**
	 * Retires a private browser item and its versions under the publication lock.
	 * The path becomes available at commit. If disk cleanup fails, repeat with
	 * the same item ID to clean up only the retired revisions. Call outside an
	 * application transaction so the retirement has committed before disk I/O.
	 *
	 * @param library - Library already authorized by the application.
	 * @param id - Stable item ID to retire or resume cleaning up.
	 * @returns Whether there was an item or outstanding cleanup in this library.
	 */
	async deleteVersionedItem(library: MediaLibrary, id: string): Promise<boolean> {
		const database = MediaLibrary.getDb();
		if (database.isTransaction) throw new Error('Versioned media retirement requires its own commit before deleting bytes.');
		const retired = MediaFile.where({ library, item: id }).whereNotNull('retiredAt');
		// Move every revision into the cleanup ledger before releasing the browser
		// path. A competing writer must attach to the old item or create a new one.
		const found = await database.transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const locked = await this.#lockMediaLibrary(library);
			const item = await MediaItem.where({ library: locked, id, type: MEDIA_ITEM_TYPE.file }).forUpdate().first();
			if (!item?.file?.id) return await MediaFile.where({ library: locked, item: id }).whereNotNull('retiredAt').count() > 0;
			await MediaFile.where({ library: locked })
				.whereRaw('(?? = ? or (?? = ? and ?? is null))', ['item_id', id, 'id', item.file.stringIdOrFail(), 'item_id'])
				.patch({ item: id, retiredAt: new Date() });
			await item.delete();
			return true;
		}));
		if (!found) return false;
		for (let file = await retired.first(); file; file = await retired.first()) {
			await this.#removeFile(file);
		}
		return true;
	}

	/** Locks the authorized library inside the caller's publication or retirement transaction. */
	async #lockMediaLibrary(library: MediaLibrary): Promise<MediaLibrary> {
		const { id, scopeType, scopeId, key } = library;
		const locked = await MediaLibrary.where({ id, scopeType, scopeId, key }).forUpdate().first();
		if (!locked) throw new Error('The scoped media library is unavailable.');
		return locked;
	}

	/** Validates the browser path without using it as an object storage key. */
	#versionTarget(value: string): { path: string; name: string; folder: string } {
		if (!value.startsWith('/') || value.endsWith('/') || value.length > 2048 ||
			value.split('/').some(segment => segment === '..') || /[\\\x00-\x1f]/.test(value)) {
			throw new Error('Invalid media version path.');
		}
		const normalized = posix.normalize(value);
		const folder = mediaFolderPath(posix.dirname(normalized));
		const name = normalizeOptionalFileName(posix.basename(normalized));
		if (!name) throw new MediaPlacementError('Invalid media version name.');
		const path = joinMediaPath(folder, name);
		checkMediaPlacement(name, path);
		return { folder, name, path };
	}

	/**
	 * A browser file's versions, newest first. The first version is included even before a
	 * second one was stored.
	 *
	 * @param itemOrId - Browser file item or id.
	 */
	async versions(itemOrId: MediaItem | string): Promise<MediaFile[]> {
		const item = await this.#resolveItem(itemOrId);
		const files = await MediaFile.where('item', item.id).orderBy('id', 'desc').all();
		const current = item.file ? item.file.stringIdOrFail() : null;
		if (current && !files.some(file => file.id === current)) files.unshift(await this.#resolveFile(current));
		return files;
	}

	/**
	 * Permanently deletes a browser file, every version of it and their stored bytes.
	 *
	 * @param itemOrId - Browser file item or id.
	 */
	async deleteItem(itemOrId: MediaItem | string): Promise<void> {
		const item = await this.#resolveItem(itemOrId);
		if (item.type !== MEDIA_ITEM_TYPE.file) throw new Error(`Media item "${item.id}" is not a file.`);
		// The current version goes last: deleting it removes the item through its foreign key.
		const current = item.file ? item.file.stringIdOrFail() : null;
		const versions = (await this.versions(item)).sort((a, b) => Number(a.id === current) - Number(b.id === current));
		for (const file of versions) await this.deleteFile(file);
	}

	/**
	 * Writes one managed file through the supplied storage operation.
	 *
	 * @param input - Shared managed-file metadata and storage options.
	 * @param size - Known byte size, or null when storage should measure it.
	 * @param write - Concrete buffered or streamed storage write.
	 * @returns Managed file row.
	 */
	async #storeFile(
		input: Omit<MediaStoreFileInput, 'contents'>,
		size: number | null,
		write: MediaFileWriter,
	): Promise<MediaFile> {
		const library = await this.#resolveLibrary(input.library);
		const mimeType = normalizeMimeType(input.mimeType, input.name);
		const requestedName = normalizeOptionalFileName(input.name);
		const diskName = input.disk || library.defaultDisk || this.storage.defaultDiskName;
		const disk = this.storage.disk(diskName);
		const file = MediaFile.create({
			library,
			disk: diskName,
			path: 'pending',
			name: 'pending',
			mimeType,
			size,
			visibility: input.visibility ?? MEDIA_FILE_VISIBILITY.private,
			source: input.source ?? null,
			meta: input.meta ?? null,
		});
		const fileId = requiredString(file.id, 'Generated media file id is required.');
		const name = requestedName || `${fileId}${extensionForMimeType(mimeType)}`;
		const path = input.path
			? normalizeStoragePath(input.path)
			: defaultFilePath(library, fileId, name);
		let wroteGeneratedPath = false;

		file.name = name;
		file.path = path;

		try {
			wroteGeneratedPath = !input.path;
			await write(
				disk,
				path,
				mimeType,
				file.visibility as StorageVisibility,
			);

			if (file.size === null || file.size === undefined) {
				file.size = await disk.size(path);
			}

			await file.save();
		} catch (error) {
			if (wroteGeneratedPath) {
				await deleteStoredFileQuietly(disk, path);
			}
			throw error;
		}

		return file;
	}

	/**
	 * Resolves a library row from a row or id.
	 *
	 * @param libraryOrId - Media library row or id.
	 * @returns Resolved media library.
	 */
	async #resolveLibrary(libraryOrId: MediaLibraryInput): Promise<MediaLibrary> {
		if (libraryOrId instanceof MediaLibrary) return libraryOrId;

		const library = await MediaLibrary.find(libraryOrId);

		if (!library) {
			throw new Error(`Media library "${libraryOrId}" was not found.`);
		}

		return library;
	}

	/** Resolves a browser item row from a row or id. */
	async #resolveItem(itemOrId: MediaItem | string): Promise<MediaItem> {
		if (itemOrId instanceof MediaItem) return itemOrId;
		const item = await MediaItem.find(itemOrId);
		if (!item) throw new Error(`Media item "${itemOrId}" was not found.`);
		return item;
	}

	/**
	 * Resolves a managed file row from a row or id.
	 *
	 * @param fileOrId - Managed file row or id.
	 * @returns Resolved managed file.
	 */
	async #resolveFile(fileOrId: MediaFile | string): Promise<MediaFile> {
		const file = fileOrId instanceof MediaFile ? fileOrId : await this.file(fileOrId);
		if (!file || file.retiredAt) {
			throw new Error(`Media file "${fileOrId instanceof MediaFile ? fileOrId.id : fileOrId}" was not found.`);
		}

		return file;
	}
}

/**
 * Creates the default display name for a new scoped library.
 *
 * @param scopeType - App-owned scope type.
 * @param key - Scope-local library key.
 * @returns Human-readable library name.
 */
function defaultLibraryName(scopeType: string, key: string): string {
	return key === MEDIA_LIBRARY_DEFAULT_KEY
		? `${scopeType} media`
		: `${scopeType} ${key}`;
}

/**
 * Normalizes a library key.
 *
 * @param key - Optional library key.
 * @returns Non-empty library key.
 */
function normalizeLibraryKey(key: string | null | undefined): string {
	return String(key || MEDIA_LIBRARY_DEFAULT_KEY).trim() || MEDIA_LIBRARY_DEFAULT_KEY;
}

/**
 * Normalizes a MIME type, falling back to the filename extension.
 *
 * @param mimeType - Optional MIME type.
 * @param name - Optional filename.
 * @returns MIME type for storage and metadata.
 */
function normalizeMimeType(mimeType: string | null | undefined, name: string | null | undefined): string {
	const value = String(mimeType || '').trim().toLowerCase();

	if (value) return value;
	if (name) return mimeTypeFromPath(name);

	return 'application/octet-stream';
}

/**
 * Normalizes and validates a MIME type supported by canonical reconstruction.
 *
 * @param value - Source image MIME type supplied by the upload adapter.
 * @returns Normalized reconstructible image MIME type.
 */
function reconstructibleImageMimeType(value: string): string {
	const mimeType = String(value || '').trim().toLowerCase();

	if (!RECONSTRUCTIBLE_IMAGE_MIME_TYPES.has(mimeType)) {
		throw new ImageReconstructionError(
			`Image MIME type "${mimeType || 'unknown'}" cannot be reconstructed.`,
		);
	}

	return mimeType;
}

/**
 * Converts an unknown stream failure into a standard Error instance.
 *
 * @param value - Error-like value emitted by a Node stream.
 * @returns Standard error preserving the available message.
 */
function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

/**
 * Normalizes a filename and removes path separators.
 *
 * @param name - Optional requested filename.
 * @param mimeType - MIME type used to choose a fallback extension.
 * @returns Safe display filename.
 */
function normalizeFileName(name: string | null | undefined, mimeType: string | null | undefined): string {
	const value = normalizeOptionalFileName(name);

	if (value) return value;

	return `file${extensionForMimeType(mimeType)}`;
}

/**
 * Normalizes an optional filename and returns null when it is empty.
 *
 * @param name - Optional requested filename.
 * @returns Safe display filename or null.
 */
function normalizeOptionalFileName(name: string | null | undefined): string | null {
	const value = String(name || '').trim().replace(/[\\/]+/g, '-').replace(/\s+/g, ' ');

	return value || null;
}

/**
 * Adds a sequence number before a filename extension when required.
 *
 * @param requestedName - Normalized browser item name requested by the caller.
 * @param sequence - One-based allocation sequence.
 * @returns Original name for sequence one, otherwise a numbered variant.
 */
function numberedMediaItemName(requestedName: string, sequence: number): string {
	if (sequence <= 1) return requestedName;

	const extensionIndex = requestedName.lastIndexOf('.');
	const hasExtension = extensionIndex > 0;
	const stem = hasExtension ? requestedName.slice(0, extensionIndex) : requestedName;
	const extension = hasExtension ? requestedName.slice(extensionIndex) : '';
	const suffix = `-${sequence}`;
	const maximumStemLength = Math.max(1, 255 - extension.length - suffix.length);

	const prefix = stem.slice(0, maximumStemLength).replace(/[\uD800-\uDBFF]$/, '');
	return `${prefix}${suffix}${extension}`;
}

/** Prevents a file placement from being reused as an ancestor directory. */
function requireDirectory(item: MediaItem): MediaItem {
	if (item.type !== MEDIA_ITEM_TYPE.directory) throw new MediaPathConflictError('Media folder path is occupied by a file.');
	return item;
}

/**
 * Builds a generated storage path for a managed file.
 *
 * @param library - Media library that owns the file.
 * @param fileId - Generated managed file id.
 * @param name - Safe file name.
 * @returns Storage path relative to the chosen disk.
 */
function defaultFilePath(library: MediaLibrary, fileId: string, name: string): string {
	const prefix = trimSlashes(library.pathPrefix || `media/${requiredString(library.id, 'Media library id is required.')}`);

	return normalizeStoragePath(`${prefix}/${fileId}/${name}`);
}

/**
 * Converts framework storage contents into a byte length.
 *
 * @param contents - Storage contents accepted by the storage service.
 * @returns Byte length for the supplied contents.
 */
function storageContentsByteLength(contents: StorageContents): number {
	if (typeof contents === 'string') return Buffer.byteLength(contents);
	if (Buffer.isBuffer(contents)) return contents.length;
	if (contents instanceof ArrayBuffer) return contents.byteLength;

	return contents.byteLength;
}

/**
 * Removes leading and trailing slashes from a storage path prefix.
 *
 * @param input - Path prefix.
 * @returns Trimmed path prefix.
 */
function trimSlashes(input: string): string {
	return input.replace(/^\/+|\/+$/g, '');
}

/**
 * Returns a conventional extension for common MIME types.
 *
 * @param mimeType - MIME type.
 * @returns File extension including the dot.
 */
function extensionForMimeType(mimeType: string | null | undefined): string {
	switch (mimeType) {
		case 'image/png':
			return '.png';
		case 'image/jpeg':
			return '.jpg';
		case 'image/webp':
			return '.webp';
		case 'application/pdf':
			return '.pdf';
		case 'text/plain':
			return '.txt';
		default:
			return '.bin';
	}
}

/**
 * Normalizes a browser path into a slash-prefixed path.
 *
 * @param value - Browser path-like value.
 * @returns Slash-prefixed browser path.
 */
function normalizeMediaPath(value: string): string {
	const path = String(value || '/').trim();
	const normalized = (path.startsWith('/') ? path : `/${path}`)
		.replace(/\/+/g, '/')
		.replace(/\/$/, '');

	return normalized || '/';
}

/**
 * Joins a media parent path and child name.
 *
 * @param parentPath - Slash-prefixed parent path.
 * @param name - Child display name.
 * @returns Slash-prefixed child path.
 */
function joinMediaPath(parentPath: string, name: string): string {
	const parent = normalizeMediaPath(parentPath);
	const child = String(name || '').trim().replace(/^\/+|\/+$/g, '') || 'Untitled';

	return parent === '/' ? `/${child}` : `${parent}/${child}`;
}

/**
 * Splits a media path into display segments.
 *
 * @param path - Slash-prefixed media path.
 * @returns Path segments without empty entries.
 */
function pathSegments(path: string): string[] {
	return normalizeMediaPath(path).split('/').filter(Boolean);
}

/**
 * Returns a required string value or throws a clear error.
 *
 * @param value - Value to inspect.
 * @param message - Error message when the value is empty.
 * @returns Non-empty string.
 */
function requiredString(value: unknown, message: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(message);
	}

	return value;
}

/**
 * Best-effort cleanup for a storage write that failed after bytes were written.
 *
 * @param disk - Storage disk that may contain the file.
 * @param path - Storage path to remove.
 */
async function deleteStoredFileQuietly(disk: StorageDisk, path: string): Promise<void> {
	try {
		await disk.delete(path);
	} catch {
		// Failed writes should preserve the original error.
	}
}

/**
 * Returns whether a database failure represents a unique-constraint conflict.
 *
 * @param error - Unknown database failure.
 * @returns True for MariaDB, PostgreSQL, or SQLite unique conflicts.
 */
function isUniqueConstraintError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;

	const code = String((error as { code?: unknown }).code ?? '');

	return code === 'ER_DUP_ENTRY'
		|| code === '23505'
		|| code === 'SQLITE_CONSTRAINT'
		|| code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/**
 * Returns whether a transaction can be retried after concurrent name allocation.
 *
 * MariaDB/MySQL may select one of two simultaneous inserts as a deadlock victim
 * before its unique constraint reports the competing path. PostgreSQL exposes
 * the equivalent deadlock and serialization failures through SQLSTATE codes.
 *
 * @param error - Unknown database failure.
 * @returns True when the current allocation attempt may safely choose another name.
 */
function isRetriableTransactionConflict(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;

	const code = String((error as { code?: unknown }).code ?? '');
	const sqlState = String((error as { sqlState?: unknown }).sqlState ?? '');

	return code === 'ER_LOCK_DEADLOCK'
		|| code === '40P01'
		|| code === '40001'
		|| sqlState === '40P01'
		|| sqlState === '40001';
}

/** The pictures `documentImages()` saved on a Word document's metadata, or undefined. */
function savedDocumentImages(meta: unknown): { images: Array<{ id: string; alt: string; before: string; after: string }>; skipped: string[] } | undefined {
	const saved = (meta as { documentImages?: { images?: unknown; skipped?: unknown } } | null | undefined)?.documentImages;
	return saved && Array.isArray(saved.images) && Array.isArray(saved.skipped) ? saved as never : undefined;
}
