/** Size of each part sent by default: 8 MiB, well under proxy request limits such as Cloudflare's 100 MB. */
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

/** Options for {@link uploadFile}. */
export interface UploadFileOptions {
	/** Bytes per part. */
	partBytes?: number;
	/** Extra headers for every request, such as a CSRF or client marker. */
	headers?: Record<string, string>;
	/** Stops the upload; the server keeps what arrived until it expires. */
	signal?: AbortSignal;
	/** Called as parts arrive, with bytes sent so far and the whole size. */
	onProgress?(sent: number, total: number): void;
	/** Tries again after a dropped connection or a server error, this many times in a row. */
	retries?: number;
	/** Fetch to use; defaults to the global one with the page's cookies. */
	fetch?: typeof fetch;
}

/** An upload refused by the server, with its status and the server's message. */
export class UploadFileError extends Error {
	constructor(message: string, readonly statusCode: number) {
		super(message);
		this.name = 'UploadFileError';
	}
}

/**
 * Sends a file to a framework upload route in parts (tus 1.0), so a large file such as a video
 * gets through proxies that cap request size and carries on after a dropped connection: it asks
 * the server how much arrived and sends the rest. Each part is a slice of the file, so the browser
 * never reads the whole file into memory. Small files take two requests.
 *
 * @param url - The upload route, such as `/api/apps/studio/…/files`.
 * @param file - The file, with its name.
 * @param options - Part size, headers, progress, cancel and retries.
 * @returns What the route's `handle` answered, such as the stored file's id.
 *
 * @example
 * const stored = await uploadFile<{ id: string }>(`/api/apps/notes/notes/${note}/files`, file, {
 * 	onProgress: (sent, total) => progress.value = sent / total,
 * });
 */
export async function uploadFile<T = unknown>(url: string, file: Blob & { name: string }, options: UploadFileOptions = {}): Promise<T> {
	const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, { credentials: 'same-origin', ...init }));
	const partBytes = Math.max(64 * 1024, options.partBytes ?? UPLOAD_PART_BYTES);
	const retries = options.retries ?? 5;
	const headers = { ...options.headers, 'Tus-Resumable': '1.0.0' };
	const started = await send(url, { method: 'POST', signal: options.signal, headers: { ...headers, 'Upload-Length': String(file.size), 'x-file-name': encodeURIComponent(file.name) } });
	if (!started.ok) throw await refused(started, file.name);
	const address = started.headers.get('Location');
	if (!address) throw new UploadFileError(`${file.name} could not be uploaded: the server gave no upload address.`, started.status);
	let offset = 0;
	let failures = 0;
	options.onProgress?.(0, file.size);
	for (;;) {
		try {
			const part = file.slice(offset, Math.min(file.size, offset + partBytes));
			const response = await send(address, { method: 'PATCH', signal: options.signal, headers: { ...headers, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) }, body: part });
			if (response.status >= 500 || response.status === 409) throw new RetryablePart(response.status);
			if (!response.ok) throw await refused(response, file.name);
			offset = Number(response.headers.get('Upload-Offset') ?? offset + part.size);
			failures = 0;
			options.onProgress?.(offset, file.size);
			if (offset >= file.size) return (response.status === 204 ? undefined : await response.json()) as T;
		} catch (error) {
			if (options.signal?.aborted || error instanceof UploadFileError) throw error;
			if (++failures > retries) throw new UploadFileError(`${file.name} could not be uploaded: the connection kept dropping.`, error instanceof RetryablePart ? error.statusCode : 0);
			await wait(Math.min(30_000, 500 * 2 ** failures), options.signal);
			// Asks how much arrived before the connection dropped, then sends from there.
			const head = await send(address, { method: 'HEAD', signal: options.signal, headers }).catch(() => null);
			if (head?.status === 404) throw new UploadFileError(`${file.name} could not be uploaded: the upload expired. Try again.`, 404);
			if (head?.ok) offset = Number(head.headers.get('Upload-Offset') ?? offset);
		}
	}
}

/** A part the server could not take now; sent again after a pause. */
class RetryablePart extends Error {
	constructor(readonly statusCode: number) { super(`Server answered ${statusCode}.`); }
}

/** The server's refusal as an error people can read. */
async function refused(response: Response, name: string): Promise<UploadFileError> {
	const data = await response.json().catch(() => ({})) as { message?: string };
	return new UploadFileError(data.message || `${name} could not be uploaded.`, response.status);
}

/** Waits, or stops early when the upload is cancelled. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
	});
}
