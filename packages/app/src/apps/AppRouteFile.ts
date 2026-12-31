import type { Readable } from 'node:stream';
import type { MediaFile } from '../media/MediaFile';
import type { StorageByteRange } from '../storage/types';

/** Media types shown in a sandbox where their scripts may run, apart from the app's pages. */
const SANDBOXED_DOCUMENTS = new Set(['text/html', 'image/svg+xml']);

/** A sandboxed page may run its own scripts and load from https, but not reach the app or post anywhere. */
const DOCUMENT_POLICY = "sandbox allow-scripts allow-forms allow-popups allow-modals; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; form-action 'none'; frame-ancestors 'self'";

/** One media file a `download` route sends; the HTTP adapter streams it with these headers, answering Range requests. */
export class AppRouteFile {
	/**
	 * @param file - The version being sent.
	 * @param open - Opens its bytes, or a range of them when a browser seeks in a video.
	 * @param pinned - True when the request named this version, so it never changes.
	 * @param attachment - True when the browser should save it.
	 */
	constructor(readonly file: MediaFile, readonly open: (range?: StorageByteRange) => Promise<Readable>, readonly pinned: boolean, readonly attachment: boolean) {}

	/** The file's size in bytes. */
	get size(): number {
		return Number(this.file.size ?? 0);
	}

	/** Response headers that keep the file from acting as the app. */
	headers(): Record<string, string> {
		const type = this.file.mimeType ?? 'application/octet-stream';
		const name = encodeURIComponent(this.file.name ?? 'file');
		return {
			'content-type': type.startsWith('text/') || type === 'image/svg+xml' || type === 'application/json' ? `${type}; charset=utf-8` : type,
			'content-disposition': `${this.attachment ? 'attachment' : 'inline'}; filename*=UTF-8''${name}`,
			'x-content-type-options': 'nosniff',
			// The app's own pages show files in frames; other sites cannot.
			'x-frame-options': 'SAMEORIGIN',
			'content-security-policy': SANDBOXED_DOCUMENTS.has(type) ? DOCUMENT_POLICY : "default-src 'none'; frame-ancestors 'self'; sandbox",
			'cross-origin-resource-policy': 'same-origin',
			'cache-control': this.pinned ? 'private, max-age=31536000, immutable' : 'private, no-cache',
		};
	}
}
