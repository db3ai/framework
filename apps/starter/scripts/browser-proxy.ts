import { stdin, stdout } from 'node:process';
import { startBrowserProxy } from '@db3.ai/app/network/playwright';

/** Runs a transport only for the caller's isolated Notes browser session. */
async function run(): Promise<void> {
	const args = process.argv.slice(2);
	const allowPrivate = args.length === 1 && args[0] === '--allow-private';
	if (args.length && !allowPrivate) throw new Error('use notes:browser-proxy [--allow-private]');
	const proxy = await startBrowserProxy({ allowPrivate });
	try {
		stdout.write(JSON.stringify(proxy.settings) + '\n');
		for await (const _chunk of stdin) {
			// The caller owns the session until it closes this pipe.
		}
	} finally {
		proxy.close();
	}
}

await run();
