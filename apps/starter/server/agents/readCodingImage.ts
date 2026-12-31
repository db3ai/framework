import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Opens a regular image inside the Notes workspace and bounds the bytes read from its handle. */
export async function readCodingImage(directory: string, path: string, maxBytes: number): Promise<Uint8Array | null> {
	if (!path || path.includes('\0') || path.replace(/\\/g, '/').split('/').includes('..')) {
		throw new Error('Use a path inside the workspace.');
	}
	const configured = resolve(directory);
	const root = await realpath(configured);
	const normalized = path.replace(/\\/g, '/');
	const fromConfigured = relative(configured, resolve(configured, normalized));
	const requested = resolve(root, inside(fromConfigured) ? fromConfigured : normalized);
	checkInside(root, requested);
	try {
		const target = await realpath(requested);
		checkInside(root, target);
		const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile()) throw new Error('The workspace path must name a regular file.');
			if (stat.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes.`);
			const bytes = Buffer.allocUnsafe(stat.size + 1);
			let position = 0;
			while (position < bytes.length) {
				const { bytesRead } = await file.read(bytes, position, bytes.length - position, position);
				if (!bytesRead) return bytes.subarray(0, position);
				position += bytesRead;
			}
			throw new Error(`${path} changed while it was being read.`);
		} finally {
			await file.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return null;
		if (code) throw new Error('The workspace image could not be read.');
		throw error;
	}
}

/** Checks the lexical path before opening and the resolved path before reading. */
function checkInside(root: string, path: string): void {
	if (!inside(relative(root, path))) {
		throw new Error('Use a path inside the workspace.');
	}
}

/** Accepts only a named path below the configured directory. */
function inside(location: string): boolean {
	return Boolean(location) && location !== '..' && !location.startsWith('..' + sep) && !isAbsolute(location);
}
