import type { FastifyReply } from 'fastify';
import type { Readable } from 'node:stream';

import type { StorageByteRange } from './types';

/**
 * The bytes a `Range` header asks for, of a file of `size` bytes: `bytes=0-99`, `bytes=100-` or the
 * last bytes, `bytes=-500`. Anything else, including several ranges, asks for the whole file.
 *
 * @param header - The request's Range header.
 * @param size - The file's size in bytes.
 * @returns The range; null for the whole file; 'unsatisfiable' when it starts past the end.
 */
export function byteRange(header: string | undefined, size: number): StorageByteRange | null | 'unsatisfiable' {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
	if (!match || (!match[1] && !match[2])) return null;
	if (!match[1]) {
		const last = Number(match[2]);
		return last > 0 && size > 0 ? { start: Math.max(size - last, 0), end: size - 1 } : 'unsatisfiable';
	}
	const start = Number(match[1]);
	const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
	if (match[2] && Number(match[2]) < start) return null;
	return start < size ? { start, end } : 'unsatisfiable';
}

/** A file to send: its size, headers and a way to open all of it or a range. */
export interface SentFile {
	size: number;
	headers: Record<string, string>;
	open(range?: StorageByteRange): Promise<Readable>;
}

/**
 * Sends a file, answering a `Range` request with 206 and only those bytes, as browsers need to
 * play and seek a video (Safari asks for every video this way). Nothing is held in memory.
 *
 * @param reply - The reply to send.
 * @param rangeHeader - The request's Range header.
 * @param file - Size, headers and how to open the bytes.
 * @returns The sent reply.
 */
export async function sendFile(reply: FastifyReply, rangeHeader: string | undefined, file: SentFile): Promise<FastifyReply> {
	const range = byteRange(rangeHeader, file.size);
	reply.headers({ ...file.headers, 'accept-ranges': 'bytes' });
	if (range === 'unsatisfiable') return reply.code(416).header('content-range', `bytes */${file.size}`).send();
	if (!range) return reply.code(200).header('content-length', String(file.size)).send(await file.open());
	return reply.code(206)
		.header('content-range', `bytes ${range.start}-${range.end}/${file.size}`)
		.header('content-length', String(range.end - range.start + 1))
		.send(await file.open(range));
}
