/** How the file viewer shows one media type. */
export type FileRenderer = 'markdown' | 'page' | 'image' | 'diagram' | 'table' | 'text' | 'download';

/**
 * Picks how to show a file from its media type. HTML and SVG are pages in a sandbox; anything
 * the browser cannot show safely is offered as a download.
 *
 * @param mimeType - The file's media type.
 */
export function fileRenderer(mimeType: string): FileRenderer {
	if (mimeType === 'text/markdown') return 'markdown';
	if (mimeType === 'text/html' || mimeType === 'image/svg+xml') return 'page';
	if (/^image\/(png|jpeg|webp|gif|avif)$/.test(mimeType)) return 'image';
	if (mimeType === 'text/vnd.mermaid') return 'diagram';
	if (mimeType === 'text/csv' || mimeType === 'text/tab-separated-values') return 'table';
	if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'text';
	return 'download';
}
