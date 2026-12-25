/** Invalid browser placement input or a file occupying the requested directory. */
export class MediaPlacementError extends Error {}

/** A file and directory would occupy the same path in an authorized library. */
export class MediaPathConflictError extends MediaPlacementError {}

/** The selected browser item or its current managed file is no longer available. */
export class MediaItemUnavailableError extends MediaPlacementError {}

/** Normalizes a browser folder path before any tree rows are created. */
export function mediaFolderPath(path: string): string {
	if (/[\\\u0000-\u001F\u007F-\u009F]/u.test(path)) throw new MediaPlacementError('Invalid media folder path.');
	const segments = path.trim().split('/').filter(Boolean).map(segment => segment.trim());
	const normalized = '/' + segments.join('/');
	if (normalized.length > 2048 || segments.some(segment => !segment || segment === '.' || segment === '..' || segment.length > 255)) {
		throw new MediaPlacementError('Invalid media folder path.');
	}
	return normalized;
}

/** Checks an explicit display name and a candidate browser path before writing the item. */
export function checkMediaPlacement(name: string, path: string): void {
	if (name === '.' || name === '..' || name.length > 255 || path.length > 2048 || /[\u0000-\u001F\u007F-\u009F]/u.test(name)) {
		throw new MediaPlacementError('Invalid media item name or path.');
	}
}
