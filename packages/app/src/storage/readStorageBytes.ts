import type { StorageDisk } from './types';

/** A stored file exceeded the caller's buffered read budget. */
export class StorageReadLimitError extends Error {
	/** Creates a failure safe to report without disclosing the disk or path. */
	constructor() {
		super('Storage byte limit exceeded.');
		this.name = 'StorageReadLimitError';
	}
}

/**
 * Reads a file into memory up to the supplied byte limit.
 *
 * The stream is released on overflow or failure. The limit applies to bytes
 * actually read, including when provider metadata is missing or stale.
 */
export async function readStorageBytes(disk: Pick<StorageDisk, 'read'>, path: string, maxBytes: number): Promise<Buffer> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw new RangeError('Storage read limit must be a nonnegative safe integer.');
	}
	const stream = await disk.read(path);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		if (Buffer.byteLength(chunk) > maxBytes - size) throw new StorageReadLimitError();
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		chunks.push(bytes);
		size += bytes.length;
	}
	return Buffer.concat(chunks, size);
}
