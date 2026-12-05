import type { SandboxMessage } from './sandboxFrame';

/**
 * Runs inside a sandbox frame: says it is ready, takes the file's bytes once, and answers
 * with what `handle` returns (plain data, copied to the page) or that it failed.
 *
 * @param handle - Reads, and may draw, the file.
 */
export function serveSandbox(handle: (bytes: ArrayBuffer) => Promise<unknown>): void {
	// Answers go only to the app that made the frame, not to whatever page might hold it later.
	const origin = document.querySelector<HTMLMetaElement>('meta[name="db3-parent-origin"]')?.content ?? '';
	const tell = (message: SandboxMessage) => { if (origin) parent.postMessage(message, origin); };
	let taken = false;
	// Not `once`: libraries post messages to this window themselves (setImmediate polyfills), and those must not use up the turn.
	async function take(bytes: ArrayBuffer): Promise<void> {
		try {
			tell({ db3Sandbox: 'done', result: await handle(bytes) });
		} catch {
			tell({ db3Sandbox: 'failed' });
		}
	}
	addEventListener('message', event => {
		if (taken || event.source !== parent || !(event.data instanceof ArrayBuffer)) return;
		taken = true;
		void take(event.data);
	});
	tell({ db3Sandbox: 'ready' });
}
