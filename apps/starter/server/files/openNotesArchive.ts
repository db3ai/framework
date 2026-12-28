import { LocalStorageDisk, type StorageDiskConfig } from '@db3.ai/app/storage';

/** Opens the archive directory selected by the app or deployment for this named binding. */
export function openNotesArchive(name: string, config: StorageDiskConfig): LocalStorageDisk {
	const root = 'archiveRoot' in config ? config.archiveRoot : undefined;
	const url = 'url' in config ? config.url : undefined;
	if (typeof root !== 'string' || !root) {
		throw new Error('A Notes archive disk requires an archiveRoot.');
	}
	if (url != null && typeof url !== 'string') {
		throw new Error('Invalid Notes disk URL.');
	}
	return new LocalStorageDisk(name, { driver: 'local', root, url: url ?? undefined });
}
