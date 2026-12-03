import { Readable } from 'node:stream';
import { MediaUploadError } from './MediaUploadError';
import { matchesUploadSignature, UPLOAD_SIGNATURE_BYTES, type MediaUploadType } from './mediaUploadTypes';

/**
 * Checks an incoming upload while it streams, so no part of it is held in memory beyond one chunk.
 * The first bytes must match the kind its name claims before the returned stream is handed back.
 * The returned stream then fails with {@link MediaUploadError} once more than `maxBytes` arrive,
 * or, for text, on the first byte that is not UTF-8 or is NUL. Storage removes the partial file
 * when the stream fails.
 *
 * @param source - The upload as it arrives, such as an HTTP request body.
 * @param type - Kind the file name claims.
 * @param maxBytes - Largest file accepted.
 * @param label - File name for messages.
 * @returns The same bytes, checked as they pass.
 */
export async function checkedUploadStream(source: Readable, type: MediaUploadType, maxBytes: number, label: string): Promise<Readable> {
	const checked = checkedChunks(source, type, maxBytes, label);
	// The first chunk is yielded only once the signature matched, so a wrong file is refused here.
	const first = await checked.next();
	return Readable.from((async function* () {
		if (!first.done) yield first.value;
		yield* checked;
	})(), { objectMode: false });
}

/** The upload's chunks: the signature checked first, then every chunk counted and, for text, decoded. */
async function* checkedChunks(source: Readable, type: MediaUploadType, maxBytes: number, label: string): AsyncGenerator<Buffer> {
	const decoder = type.signature === 'text' ? new TextDecoder('utf-8', { fatal: true }) : null;
	let head: Buffer | null = Buffer.alloc(0);
	let received = 0;
	/** Counts and checks one chunk before it is passed on. */
	const check = (chunk: Buffer) => {
		received += chunk.length;
		if (received > maxBytes) throw new MediaUploadError(`${label} is larger than ${formatBytes(maxBytes)}.`);
		if (decoder) {
			if (chunk.includes(0)) throw new MediaUploadError(`${label} is not a ${type.label} file.`);
			try { decoder.decode(chunk, { stream: true }); } catch (error) { throw new MediaUploadError(`${label} is not UTF-8 text.`, { cause: error }); }
		}
		return chunk;
	};
	try {
		for await (const value of source) {
			const chunk = Buffer.from(value as Uint8Array);
			if (!head) { yield check(chunk); continue; }
			head = Buffer.concat([head, chunk]);
			if (head.length < UPLOAD_SIGNATURE_BYTES) continue;
			if (!matchesUploadSignature(type, head)) throw new MediaUploadError(`${label} is not a ${type.label} file.`);
			const start = head;
			head = null;
			yield check(start);
		}
		if (head) {
			if (!head.length) throw new MediaUploadError(`${label} is empty.`);
			if (!matchesUploadSignature(type, head)) throw new MediaUploadError(`${label} is not a ${type.label} file.`);
			yield check(head);
		}
		if (decoder) {
			try { decoder.decode(); } catch (error) { throw new MediaUploadError(`${label} is not UTF-8 text.`, { cause: error }); }
		}
	} finally {
		source.destroy();
	}
}

/** A byte count as people read it, such as "20 MB". */
function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} bytes`;
}
