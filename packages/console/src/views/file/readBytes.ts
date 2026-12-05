/** A file bigger than a viewer reads into the page; it is offered as a download instead. */
export class FileTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`This file is over ${Math.round(maxBytes / 1024 / 1024)} MB, too big to show here.`);
	}
}

/**
 * Reads a file's bytes, stopping with {@link FileTooLargeError} as soon as the stream passes
 * `maxBytes`, so a huge file never fills the page's memory.
 *
 * @param url - The file's address.
 * @param maxBytes - Most bytes read.
 * @param signal - Cancels the read when the view changes.
 */
export async function readBytes(url: string, maxBytes: number, signal?: AbortSignal): Promise<Blob> {
	const response = await fetch(url, { credentials: 'same-origin', signal });
	if (!response.ok || !response.body) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
	if (Number(response.headers.get('content-length') ?? 0) > maxBytes) { await response.body.cancel(); throw new FileTooLargeError(maxBytes); }
	const reader = response.body.getReader();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return new Blob(chunks);
		size += value.byteLength;
		if (size > maxBytes) { await reader.cancel(); throw new FileTooLargeError(maxBytes); }
		chunks.push(value);
	}
}
