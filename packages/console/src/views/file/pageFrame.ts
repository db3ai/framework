/**
 * What a previewed HTML page may do: run its own scripts and load from https, but never reach
 * the app it is shown in or send anything anywhere. The frame's `sandbox` (without
 * `allow-same-origin`) gives it no origin; this policy, set first in the page, closes the network.
 */
const PAGE_POLICY = "default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; form-action 'none'";

/** The frame `sandbox` a previewed page runs under. */
export const PAGE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals';

/**
 * Wraps an HTML file for a sandboxed `srcdoc` frame, with its policy before anything it holds.
 *
 * @param html - The file's text.
 */
export function pageDocument(html: string): string {
	return `<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">${html}`;
}
