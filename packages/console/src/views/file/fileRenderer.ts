/** How the file viewer shows one media type. */
export type FileRenderer = 'markdown' | 'page' | 'image' | 'diagram' | 'table' | 'text' | 'download';

/**
 * Picks how to show a file from its media type. HTML is a page in a sandbox; SVG and Mermaid are
 * diagrams people can zoom and pan; anything the browser cannot show safely is offered as a download.
 *
 * @param mimeType - The file's media type.
 */
export function fileRenderer(mimeType: string): FileRenderer {
	if (mimeType === 'text/markdown') return 'markdown';
	if (mimeType === 'text/html') return 'page';
	if (/^image\/(png|jpeg|webp|gif|avif)$/.test(mimeType)) return 'image';
	if (mimeType === 'text/vnd.mermaid' || mimeType === 'image/svg+xml') return 'diagram';
	if (mimeType === 'text/csv' || mimeType === 'text/tab-separated-values') return 'table';
	if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'text';
	return 'download';
}
