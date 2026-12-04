/** Most characters of a file the viewer reads into the page. */
export const MAX_VIEW_CHARACTERS = 2_000_000;

/**
 * Fetches a file as text, stopping at {@link MAX_VIEW_CHARACTERS} so a large upload never
 * fills the page's memory.
 *
 * @param url - The file's address.
 * @param signal - Cancels the read when the view changes.
 * @returns The text and whether it was cut short.
 */
export async function readText(url: string, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> {
	const response = await fetch(url, { credentials: 'same-origin', signal });
	if (!response.ok || !response.body) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let text = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return { text, truncated: false };
		text += value;
		if (text.length > MAX_VIEW_CHARACTERS) { await reader.cancel(); return { text: text.slice(0, MAX_VIEW_CHARACTERS), truncated: true }; }
	}
}
