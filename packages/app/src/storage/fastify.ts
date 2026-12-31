import type { FastifyInstance } from 'fastify';

import { mimeTypeFromPath } from './mimeTypeFromPath';
import { normalizeStoragePath } from './path';
import { sendFile } from './sendFile';
import type { Storage } from './Storage';

export { byteRange, sendFile, type SentFile } from './sendFile';

/** Where `serveStorage` publishes a disk. */
export interface ServeStorageOptions {
	/** Address the files appear under, such as `/media`. */
	path: string;
	/** Disk to serve, such as the `media` disk db3 Cloud gives the app. */
	disk: string;
	/** Folder of the disk to serve; the whole disk when left out. */
	folder?: string;
	/** How long browsers and CDNs may keep a file, in seconds; 3600 by default. */
	maxAgeSeconds?: number;
}

/**
 * Publishes one storage disk (or a folder of it) at an address, for files every visitor may see,
 * such as a website's videos and images kept out of git. Videos play and seek: a `Range` request
 * gets only those bytes, read from that place in the file or bucket. Files are sent as data, never
 * as pages of the app, so an uploaded HTML or SVG file can't run on the app's origin.
 *
 * @example
 * serveStorage(server, app().storage, { path: '/media', disk: 'media' });
 * // <video src="/media/videos/hero.mp4"> plays the disk's videos/hero.mp4
 *
 * @param server - The app's Fastify server.
 * @param storage - The app's storage.
 * @param options - Address, disk and folder.
 */
export function serveStorage(server: FastifyInstance, storage: Storage, options: ServeStorageOptions): void {
	const prefix = `/${options.path.split('/').filter(Boolean).join('/')}`;
	const folder = options.folder?.split('/').filter(Boolean).join('/') ?? '';
	server.get(`${prefix === '/' ? '' : prefix}/*`, async (request, reply) => {
		let path: string;
		try { path = normalizeStoragePath([folder, decodeURIComponent((request.params as { '*': string })['*'])].filter(Boolean).join('/')); }
		catch { return reply.code(404).send({ message: 'Not found.' }); }
		const disk = storage.disk(options.disk);
		const size = await disk.size(path).catch(() => null);
		if (size === null) return reply.code(404).send({ message: 'Not found.' });
		return sendFile(reply, request.headers.range, {
			size,
			headers: {
				'content-type': mimeTypeFromPath(path),
				'x-content-type-options': 'nosniff',
				'content-security-policy': "default-src 'none'; sandbox",
				'cache-control': `public, max-age=${options.maxAgeSeconds ?? 3600}`,
			},
			open: range => disk.readStream(path, range),
		});
	});
}
