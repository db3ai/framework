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
	const chunks = source[Symbol.asyncIterator]();
	const head: Buffer[] = [];
	let headLength = 0;
	while (headLength < UPLOAD_SIGNATURE_BYTES) {
		const next = await chunks.next();
		if (next.done) break;
		const chunk = Buffer.from(next.value);
		head.push(chunk);
		headLength += chunk.length;
	}
	const start = Buffer.concat(head);
	if (!start.length) throw new MediaUploadError(`${label} is empty.`);
	if (!matchesUploadSignature(type, start)) {
		await chunks.return?.();
		throw new MediaUploadError(`${label} is not a ${type.label} file.`);
	}
	const decoder = type.signature === 'text' ? new TextDecoder('utf-8', { fatal: true }) : null;
	let received = 0;
	/** Passes each chunk on after counting it and, for text, decoding it. */
	const check = (chunk: Buffer) => {
		received += chunk.length;
		if (received > maxBytes) throw new MediaUploadError(`${label} is larger than ${formatBytes(maxBytes)}.`);
		if (decoder) {
			if (chunk.includes(0)) throw new MediaUploadError(`${label} is not a ${type.label} file.`);
			try { decoder.decode(chunk, { stream: true }); } catch (error) { throw new MediaUploadError(`${label} is not UTF-8 text.`, { cause: error }); }
		}
		return chunk;
	};
	return Readable.from((async function* () {
		yield check(start);
		for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield check(Buffer.from(next.value));
		if (decoder) {
			try { decoder.decode(); } catch (error) { throw new MediaUploadError(`${label} is not UTF-8 text.`, { cause: error }); }
		}
	})(), { objectMode: false });
}

/** A byte count as people read it, such as "20 MB". */
function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} bytes`;
}
