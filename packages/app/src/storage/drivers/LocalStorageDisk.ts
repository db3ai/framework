import { FileStorage } from '@flystorage/file-storage';
import { LocalStorageAdapter } from '@flystorage/local-fs';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Readable } from 'node:stream';

import { resolveLocalStoragePath } from '../path';
import type { LocalStorageDiskConfig, StorageByteRange } from '../types';
import { FlystorageDisk } from './FlystorageDisk';

/**
 * Local filesystem storage disk.
 *
 * Paths are always relative to the configured disk root. The disk rejects empty,
 * absolute, and parent-directory paths before touching the filesystem.
 */
export class LocalStorageDisk extends FlystorageDisk {
	private readonly root: string;

	/**
	 * Creates a local disk backed by Flystorage's local filesystem adapter.
	 *
	 * @param name - Configured disk name.
	 * @param config - Local disk configuration.
	 */
	constructor(name: string, config: LocalStorageDiskConfig = { driver: 'local' }) {
		const root = resolve(config.root ?? 'storage/app');

		super(name, new FileStorage(new LocalStorageAdapter(root, {
			publicUrlOptions: {
				baseUrl: config.url?.replace(/\/+$/, ''),
			},
		})));

		this.root = root;
	}

	/**
	 * Returns the absolute local filesystem path for a storage path.
	 *
	 * @param path - Relative storage path to resolve.
	 * @returns Absolute filesystem path inside the disk root.
	 */
	path(path: string): string {
		return resolveLocalStoragePath(this.root, path);
	}

	/**
	 * Reads a file, or only `range` of it straight from that place in the file.
	 *
	 * @param path - Relative storage path to read.
	 * @param range - First and last byte, both included.
	 * @returns Readable stream for the stored file.
	 */
	override async readStream(path: string, range?: StorageByteRange): Promise<Readable> {
		if (!range) return super.readStream(path);
		const file = this.path(path);
		await access(file);
		return createReadStream(file, range);
	}
}
