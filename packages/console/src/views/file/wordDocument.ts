/** Largest Word document the viewer reads into the page; bigger ones are offered as a download. */
export const MAX_WORD_BYTES = 25 * 1024 * 1024;

/** Word's media type for `.docx`. */
export const WORD_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * What a previewed Word document may do: nothing but show itself. No scripts and no network;
 * styles, pictures and fonts come only from inside the document as `data:` addresses.
 */
const WORD_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** The frame `sandbox` a Word document is shown under: no scripts, links open in a new tab. */
export const WORD_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox';

/** Pages fit narrow screens instead of keeping Word's paper width. */
const WORD_STYLE = '<style>html,body{margin:0}.docx-wrapper{min-height:100vh;box-sizing:border-box;background:#e9ebef!important}@media (max-width:760px){.docx-wrapper{padding:12px!important}.docx-wrapper>section.docx{width:auto!important;min-height:0!important;padding:20px!important}}</style>';

/**
 * Reads a file's bytes, refusing one bigger than {@link MAX_WORD_BYTES} as soon as the stream
 * passes it, so a huge upload never fills the page's memory.
 *
 * @param url - The file's address.
 * @param signal - Cancels the read when the view changes.
 */
export async function readWordBytes(url: string, signal?: AbortSignal): Promise<Blob> {
	const response = await fetch(url, { credentials: 'same-origin', signal });
	if (!response.ok || !response.body) throw new Error(response.status === 404 ? 'This file is no longer available.' : 'The file could not be loaded.');
	if (Number(response.headers.get('content-length') ?? 0) > MAX_WORD_BYTES) { await response.body.cancel(); throw new WordTooLargeError(); }
	const reader = response.body.getReader();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return new Blob(chunks);
		size += value.byteLength;
		if (size > MAX_WORD_BYTES) { await reader.cancel(); throw new WordTooLargeError(); }
		chunks.push(value);
	}
}

/** A Word document too big to show in the page. */
export class WordTooLargeError extends Error {
	constructor() { super(`This document is over ${MAX_WORD_BYTES / 1024 / 1024} MB, too big to show here. Download it to read it.`); }
}

/**
 * Keeps a rendered element harmless however the document was written: no event attributes,
 * links only to web pages, email or places in the document, pictures only from the document.
 * The frame's policy and sandbox stop scripts anyway; this keeps links from being a way round them.
 *
 * @param root - A rendered node; it and everything inside are cleaned in place.
 */
export function cleanWordNode(root: Element): void {
	for (const element of [root, ...root.querySelectorAll('*')]) {
		for (const attribute of [...element.attributes]) if (/^on/i.test(attribute.name) || attribute.name === 'srcdoc') element.removeAttribute(attribute.name);
		if (/^(script|iframe|object|embed|frame|base|meta|link|form)$/i.test(element.tagName)) { element.remove(); continue; }
		if (element.tagName.toLowerCase() === 'style') element.textContent = element.textContent.replaceAll('</', '<\\/');
		const href = element.getAttribute('href');
		if (href !== null) {
			if (href.startsWith('#')) { element.setAttribute('href', `about:srcdoc${href}`); element.setAttribute('target', '_self'); }
			else if (/^(https?:|mailto:)/i.test(href.trim())) { element.setAttribute('target', '_blank'); element.setAttribute('rel', 'noopener noreferrer'); }
			else element.removeAttribute('href');
		}
		const src = element.getAttribute('src');
		if (src !== null && !src.startsWith('data:')) element.removeAttribute('src');
	}
}

/**
 * Draws a Word document as HTML with its pages, fonts, pictures, headers and footers.
 * docx-preview loads only the first time a document is shown; pictures and fonts are
 * inlined as `data:` addresses, since the frame that shows them has no origin to load from.
 *
 * @param bytes - The `.docx` file.
 * @returns The document's styles and pages as one HTML string.
 */
export async function wordHtml(bytes: Blob): Promise<string> {
	const { parseAsync, renderDocument } = await import('docx-preview');
	const options = { useBase64URL: true, renderAltChunks: false, renderComments: false, experimental: false };
	let nodes: Node[];
	try {
		nodes = await renderDocument(await parseAsync(bytes, options), options);
	} catch {
		throw new Error('This Word document could not be read. Download it to open it in Word.');
	}
	return nodes.map(node => {
		if (!(node instanceof Element)) return '';
		cleanWordNode(node);
		return node.outerHTML;
	}).join('');
}

/**
 * Wraps rendered Word HTML for a sandboxed `srcdoc` frame, with its policy before anything it holds.
 *
 * @param html - The document as {@link wordHtml} drew it.
 */
export function wordDocument(html: string): string {
	return `<meta http-equiv="Content-Security-Policy" content="${WORD_POLICY}">${WORD_STYLE}${html}`;
}
