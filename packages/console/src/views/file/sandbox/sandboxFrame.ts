/**
 * A sandbox frame reads files people upload (Word, Excel) with its own script, in a frame with
 * no origin. A crafted file, or a fault in the library that reads it, never runs with the app's
 * session: the frame cannot reach the app, its cookies or the network.
 */

/** The frame `sandbox`: its script runs, with no origin. Links it shows open in a new tab. */
export const SANDBOX_FRAME = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

/** What the frame and the page that holds it say to each other. The page answers `ready` with the file's bytes. */
export type SandboxMessage = { db3Sandbox: 'ready' } | { db3Sandbox: 'done'; result: unknown } | { db3Sandbox: 'failed' };

/**
 * The page inside a sandbox frame. Its only script is `scriptUrl`; it loads nothing else, and
 * pictures and fonts come only as `data:` addresses from the file itself.
 *
 * @param scriptUrl - Absolute http(s) address of the frame's bundled script.
 * @param parentOrigin - The app's origin; the frame answers only to it.
 * @param style - Styles for what the script draws.
 */
export function sandboxDocument(scriptUrl: string, parentOrigin: string, style = ''): string {
	const src = new URL(scriptUrl);
	if (!/^https?:$/.test(src.protocol)) throw new Error('A sandbox script must load over http(s).');
	const script = src.href.replace(/[";\s<>]/g, character => encodeURIComponent(character));
	const policy = `default-src 'none'; script-src ${script}; style-src 'unsafe-inline'; img-src data:; font-src data:`;
	const origin = new URL(parentOrigin).origin;
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="db3-parent-origin" content="${origin}"><style>${style.replaceAll('<', '\\3c ')}</style><script src="${script}"></script>`;
}
