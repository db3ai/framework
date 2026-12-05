import type { Component } from 'vue';

/** A file to preview: what it is called, its media type, and where its bytes are read. */
export interface PreviewFile {
	name: string;
	mimeType: string;
	/** Read with `fetch`, so the route only has to send the bytes. */
	url: string;
}

/**
 * Which files a viewer shows. Viewers are tried by exact file name or pattern first, then by
 * extension, then by media type, then by `test`; the first viewer to match at the most specific
 * level wins, so a viewer for `db3.app.json` beats the JSON text viewer.
 */
export interface FileViewerMatch {
	/** One word for the viewer, such as `word`; apps use it to label and group files. */
	name: string;
	/** Exact file names (`db3.app.json`) or patterns (`/^\.env(\..+)?$/`), matched against the last path part. */
	filenames?: (string | RegExp)[];
	/** Extensions without the dot, lower case: `['docx']`. */
	extensions?: string[];
	/** Media types: `['text/csv']`. */
	types?: string[];
	/** Anything else, checked last, such as every `text/*` type. */
	test?: (file: Pick<PreviewFile, 'name' | 'mimeType'>) => boolean;
}

/**
 * A viewer: what it matches and the component that shows a file. The component gets
 * `file` ({@link PreviewFile}), `downloadUrl` and `viewIcon` props, reads the bytes itself from
 * `file.url`, and may emit `open-view` for view links.
 */
export interface FileViewer extends FileViewerMatch {
	component: Component;
}

const builtIn: FileViewer[] = [];
const added: FileViewer[] = [];

/** Sets the viewers the console ships; `builtInViewers.ts` calls it once. */
export function setBuiltInFileViewers(viewers: FileViewer[]): void {
	builtIn.splice(0, builtIn.length, ...viewers);
}

/**
 * Adds a viewer for every file preview in this app: the storage browser, file views and
 * anything else that uses `FilePreview`. A viewer added later is tried before those added
 * earlier and before the built-in ones, so an app can take over any file it knows better.
 *
 * @example
 * registerFileViewer({ name: 'db3-app', filenames: ['db3.app.json'], component: defineAsyncComponent(() => import('./AppConfigViewer.vue')) });
 * @returns A function that removes the viewer again.
 */
export function registerFileViewer(viewer: FileViewer): () => void {
	added.unshift(viewer);
	return () => { const index = added.indexOf(viewer); if (index >= 0) added.splice(index, 1); };
}

/**
 * The viewer that shows a file, or null when none does and it is offered as a download.
 *
 * @param file - The file's name (or path) and media type.
 */
export function fileViewer(file: Pick<PreviewFile, 'name' | 'mimeType'>): FileViewer | null {
	const viewers = [...added, ...builtIn];
	const name = file.name.split('/').at(-1) ?? file.name;
	const extension = name.includes('.') ? (name.split('.').at(-1) ?? '').toLowerCase() : '';
	return viewers.find(viewer => viewer.filenames?.some(pattern => typeof pattern === 'string' ? pattern === name : pattern.test(name)))
		?? viewers.find(viewer => extension !== '' && viewer.extensions?.includes(extension))
		?? viewers.find(viewer => viewer.types?.includes(file.mimeType))
		?? viewers.find(viewer => viewer.test?.(file))
		?? null;
}
