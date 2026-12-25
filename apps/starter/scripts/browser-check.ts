import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

const viewport = { width: 900, height: 640 };

interface Point { x: number; y: number }
interface BrowserAction extends Point {
	type: string;
	button?: string;
	scroll_x?: number;
	scroll_y?: number;
	text?: string;
	keys?: string[];
	path?: Point[];
}

interface NotesBrowserCheck {
	target: string;
	prompt: string;
	command?: readonly string[];
	env?: NodeJS.ProcessEnv;
	browser?: Browser;
	prepare?(context: BrowserContext): Promise<void>;
	observe?(page: Page): Promise<void>;
	inspect?(page: Page): Promise<void>;
}

/** Launches and owns one dedicated Chromium process for local Notes browser checks. */
export async function openNotesCheckBrowser(env = process.env): Promise<{ browser: Browser; close(): Promise<void> }> {
	const executablePath = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const server = await chromium.launchServer({
		headless: true, ...(executablePath ? { executablePath } : {}),
		args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--disable-background-networking'],
	});
	const chrome = server.process();
	try {
		const browser = await chromium.connect(server.wsEndpoint());
		return {
			browser,
			/** Disconnects Playwright and verifies that the owned test browser exited. */
			async close() {
				try { await browser.close(); }
				finally {
					await server.close();
					if (chrome.exitCode === null && chrome.signalCode === null) throw new Error('The Notes test browser did not close.');
				}
			},
		};
	} catch (error) {
		await server.close();
		throw error;
	}
}

/** Maps the provider's key names to page-scoped Playwright keys. */
function browserKey(key: string): string {
	const names: Record<string, string> = {
		ENTER: 'Enter', RETURN: 'Enter', TAB: 'Tab', ESC: 'Escape', ESCAPE: 'Escape',
		SPACE: 'Space', BACKSPACE: 'Backspace', DELETE: 'Delete', DEL: 'Delete', HOME: 'Home', END: 'End',
		PAGEUP: 'PageUp', PAGEDOWN: 'PageDown', UP: 'ArrowUp', ARROWUP: 'ArrowUp',
		DOWN: 'ArrowDown', ARROWDOWN: 'ArrowDown', LEFT: 'ArrowLeft', ARROWLEFT: 'ArrowLeft',
		RIGHT: 'ArrowRight', ARROWRIGHT: 'ArrowRight', CTRL: 'Control', CONTROL: 'Control',
		SHIFT: 'Shift', ALT: 'Alt', OPTION: 'Alt', META: 'Meta', CMD: 'Meta', COMMAND: 'Meta',
	};
	const known = names[key.toUpperCase()];
	if (known) return known;
	if (/^[a-zA-Z0-9]$/u.test(key)) return key;
	throw new Error('Unsupported browser key.');
}

/** Checks a point against the owned browser's fixed original resolution. */
function point(value: Point): void {
	if (!Number.isInteger(value?.x) || !Number.isInteger(value.y) ||
		value.x < 0 || value.x >= viewport.width || value.y < 0 || value.y >= viewport.height) {
		throw new Error('Browser coordinates leave the test viewport.');
	}
}

/** Applies a bounded browser operation to the original page only. */
async function act(page: Page, action: BrowserAction): Promise<void> {
	switch (action.type) {
		case 'click': {
			point(action);
			const button = action.button === 'wheel' ? 'middle' : action.button;
			if (button !== 'left' && button !== 'middle' && button !== 'right') throw new Error('Unsupported browser button.');
			return await page.mouse.click(action.x, action.y, { button });
		}
		case 'double_click':
			point(action);
			return await page.mouse.dblclick(action.x, action.y);
		case 'move':
			point(action);
			return await page.mouse.move(action.x, action.y);
		case 'scroll':
			point(action);
			if (!Number.isInteger(action.scroll_x) || !Number.isInteger(action.scroll_y) ||
				Math.abs(action.scroll_x!) > 4000 || Math.abs(action.scroll_y!) > 4000) throw new Error('Browser scroll exceeds its bounds.');
			await page.mouse.move(action.x, action.y);
			return await page.mouse.wheel(action.scroll_x!, action.scroll_y!);
		case 'keypress':
			if (!Array.isArray(action.keys) || action.keys.length < 1 || action.keys.length > 4) throw new Error('Unsupported browser key chord.');
			return await page.keyboard.press(action.keys.map(browserKey).join('+'));
		case 'type':
			if (typeof action.text !== 'string' || action.text.length > 4000) throw new Error('Browser input exceeds its bounds.');
			return await page.keyboard.insertText(action.text);
		case 'drag': {
			if (!Array.isArray(action.path) || action.path.length < 2 || action.path.length > 50) throw new Error('Invalid browser drag path.');
			action.path.forEach(point);
			const [first, ...rest] = action.path;
			await page.mouse.move(first!.x, first!.y);
			try {
				await page.mouse.down();
				for (const position of rest) await page.mouse.move(position.x, position.y);
			} finally {
				await page.mouse.up();
			}
			return;
		}
		case 'wait':
			return await page.waitForTimeout(500);
		default:
			throw new Error('Unsupported browser action.');
	}
}

/** Runs one framework agent against a loopback page in a dedicated Chromium context. */
export async function runNotesBrowserCheck(options: NotesBrowserCheck): Promise<string> {
	const target = new URL(options.target);
	if (!['127.0.0.1', '[::1]'].includes(target.hostname) || !['http:', 'https:'].includes(target.protocol) ||
		target.username || target.password || !options.prompt.trim() || options.prompt.length > 4000) {
		throw new Error('Provide a local Notes URL and a bounded browser-check prompt.');
	}
	const [program, ...args] = options.command ?? [
		process.execPath, '--import', 'tsx', fileURLToPath(new URL('browser-check-agent.ts', import.meta.url)),
	];
	if (!program) throw new Error('The browser agent command is missing.');
	const env = { ...process.env, ...options.env };
	const owned = options.browser ? undefined : await openNotesCheckBrowser(env);
	const browser = options.browser ?? owned!.browser;
	let context: BrowserContext | undefined;
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), 90_000);
	/** Ends the owned browser session when this command is interrupted. */
	const stop = () => deadline.abort();
	process.once('SIGTERM', stop);
	process.once('SIGINT', stop);
	try {
		context = await browser.newContext({ viewport, deviceScaleFactor: 1, serviceWorkers: 'block', acceptDownloads: false });
		await options.prepare?.(context);
		const page = await context.newPage();
		page.setDefaultTimeout(5_000);
		context.on('page', opened => { void opened.close().catch(() => undefined); });
		await context.routeWebSocket('**/*', socket => socket.close());
		await context.route('**/*', route => URL.parse(route.request().url())?.origin === target.origin ?
			route.continue() : route.abort('blockedbyclient'));
		const reply = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 8_000 });
		if (!reply?.ok() || URL.parse(page.url())?.origin !== target.origin) {
			throw new Error(`Unable to open the selected local Notes page (${reply?.status() ?? 'no HTTP response'}).`);
		}
		deadline.signal.throwIfAborted();
		const child = spawn(program, [...args, options.prompt], { env, stdio: ['pipe', 'pipe', 'pipe'] });
		const exited = once(child, 'close');
		void exited.catch(() => undefined);
		let diagnostic = '';
		child.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-1200); });
		child.stdin.on('error', () => undefined);
		const lines = createInterface({ input: child.stdout });
		/** Closes the two processes owned by this browser check when the run expires. */
		const abort = () => {
			child.stdin.end();
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
			void context?.close().catch(() => undefined);
		};
		deadline.signal.addEventListener('abort', abort, { once: true });
		let result: string | undefined;
		let actions = 0;
		let observed = false;
		try {
			for await (const line of lines) {
				if (!line.startsWith('{')) continue;
				const frame = JSON.parse(line);
				if (frame.kind === 'browser_result' && typeof frame.text === 'string') {
					result = frame.text;
					child.stdin.end();
					continue;
				}
				if (frame.kind !== 'browser_request' || typeof frame.action?.type !== 'string' || result !== undefined) continue;
				try {
					deadline.signal.throwIfAborted();
					if (URL.parse(page.url())?.origin !== target.origin) throw new Error('The Notes page left its authorized origin.');
					if (frame.action.type === 'screenshot') {
						await options.observe?.(page);
						const png = await page.screenshot({ animations: 'disabled', caret: 'hide', timeout: 5_000 });
						if (png.length > 8 << 20) throw new Error('Browser image exceeds its bounds.');
						observed = true;
						child.stdin.write(JSON.stringify({ ok: true, png: png.toString('base64') }) + '\n');
					} else {
						if (!observed || ++actions > 60) throw new Error('Browser action exceeds its admitted scope.');
						await act(page, frame.action);
						child.stdin.write('{"ok":true}\n');
					}
				} catch {
					child.stdin.write('{"ok":false}\n');
				}
			}
			const [code, signal] = await exited;
			await options.inspect?.(page);
			if (code !== 0 || signal || result === undefined) throw new Error(diagnostic.trim() || 'The Notes browser agent did not finish.');
			return result;
		} finally {
			deadline.signal.removeEventListener('abort', abort);
			lines.close();
			child.stdin.end();
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
			await exited.catch(() => undefined);
		}
	} finally {
		clearTimeout(timer);
		process.off('SIGTERM', stop);
		process.off('SIGINT', stop);
		try {
			await context?.close();
		} finally {
			await owned?.close();
		}
	}
}

/** Runs the browser reference with the TypeScript agent or the given native Notes command. */
async function main(): Promise<void> {
	const [target, prompt, separator, ...command] = process.argv.slice(2);
	if (!target || !prompt || separator !== undefined && (separator !== '--' || !command.length)) {
		throw new Error('Use notes:browser-check URL PROMPT [-- PROGRAM ARGS...]');
	}
	console.log(await runNotesBrowserCheck({ target, prompt, ...(command.length ? { command } : {}) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
