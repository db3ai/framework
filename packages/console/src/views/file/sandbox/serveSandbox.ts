import type { SandboxMessage } from './sandboxFrame';

/**
 * Runs inside a sandbox frame: says it is ready, takes the file's bytes once, and answers
 * with what `handle` returns (plain data, copied to the page) or that it failed.
 *
 * @param handle - Reads, and may draw, the file.
 */
export function serveSandbox(handle: (bytes: ArrayBuffer) => Promise<unknown>): void {
	const tell = (message: SandboxMessage) => { parent.postMessage(message, '*'); };
	let taken = false;
	// Not `once`: libraries post messages to this window themselves (setImmediate polyfills), and those must not use up the turn.
	addEventListener('message', async event => {
		if (taken || event.source !== parent || !(event.data instanceof ArrayBuffer)) return;
		taken = true;
		try {
			tell({ db3Sandbox: 'done', result: await handle(event.data) });
		} catch {
			tell({ db3Sandbox: 'failed' });
		}
	});
	tell({ db3Sandbox: 'ready' });
}
