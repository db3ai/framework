import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import type { BrowserProxySettings } from '@db3.ai/app/network/playwright';

const viewport = { width: 640, height: 480 };
const maximumInput = 8_192;
const maximumOutput = 2 << 20;

interface Capture {
	url: string;
	origin?: string;
	proxy: BrowserProxySettings;
}

/** Accepts only the fixed capture job and a locally issued browser proxy credential. */
async function readCapture(request: IncomingMessage): Promise<Capture> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		if (bytes > maximumInput) throw new Error('capture input limit');
		chunks.push(chunk);
	}
	const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
	if (!value || typeof value.url !== 'string' || Buffer.byteLength(value.url) > 2048 || !value.proxy) throw new Error('capture input');
	const target = URL.parse(value.url);
	if (!target || !['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('capture target');
	const origin = typeof value.origin === 'string' ? URL.parse(value.origin)?.origin : undefined;
	if (value.origin !== undefined && target.origin !== origin) throw new Error('capture origin');
	const { server, username, password } = value.proxy;
	const endpoint = typeof server === 'string' ? URL.parse(server) : null;
	if (!endpoint || !endpoint.port || server !== 'http://127.0.0.1:' + endpoint.port ||
		username !== 'db3-browser' || typeof password !== 'string' || !/^[0-9a-f]{64}$/.test(password)) {
		throw new Error('capture proxy');
	}
	return { url: target.href, origin, proxy: { server, username, password, bypass: '<-loopback>' } };
}

/** Captures a viewport in a fresh context that uses the caller's guarded proxy. */
async function capture(browser: Browser, input: Capture, signal: AbortSignal): Promise<Buffer> {
	const context = await browser.newContext({ proxy: input.proxy, viewport, serviceWorkers: 'block', acceptDownloads: false });
	/** Ends the browser task when the requesting process disconnects or times out. */
	const stop = () => { void context.close().catch(() => undefined); };
	signal.addEventListener('abort', stop, { once: true });
	try {
		signal.throwIfAborted();
		await context.routeWebSocket('**/*', socket => socket.close());
		if (input.origin) {
			await context.route('**/*', route => URL.parse(route.request().url())?.origin === input.origin
				? route.continue() : route.abort('blockedbyclient'));
		}
		const page = await context.newPage();
		const response = await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 8_000 });
		if (!response?.ok() || input.origin && URL.parse(page.url())?.origin !== input.origin) throw new Error('capture navigation');
		const png = await page.screenshot({ animations: 'disabled', caret: 'hide', timeout: 4_000 });
		if (png.length > maximumOutput) throw new Error('capture output limit');
		return png;
	} finally {
		signal.removeEventListener('abort', stop);
		await context.close();
	}
}

/** Serves bounded, authenticated capture jobs on loopback using one owned Chromium process. */
async function main(): Promise<void> {
	const token = process.env.DB3_NOTES_CAPTURE_TOKEN ?? '';
	const port = Number(process.env.DB3_NOTES_CAPTURE_WORKER_PORT ?? '0');
	if (!/^[A-Za-z0-9_-]{32,256}$/.test(token) || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error('Configure DB3_NOTES_CAPTURE_TOKEN and a valid DB3_NOTES_CAPTURE_WORKER_PORT.');
	}
	const expected = Buffer.from('Bearer ' + token);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const browserProcess = await chromium.launchServer({
		headless: true, ...(executablePath ? { executablePath } : {}),
		args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--disable-background-networking'],
	});
	const ownedChrome = browserProcess.process();
	let browser: Browser | undefined;
	let busy = false;
	const shutdown = new AbortController();
	const server = createServer({ requestTimeout: 12_000, maxHeaderSize: 8_192 }, (request, response) => {
		void serve(request, response).catch(() => {
			if (!response.headersSent && !response.destroyed) response.writeHead(502).end();
		});
	});
	/** Keeps the worker's private proxy settings and capture result on the authorized hop. */
	async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method !== 'POST' || request.url !== '/capture') {
			response.writeHead(404).end();
			return;
		}
		const received = Buffer.from(request.headers.authorization ?? '');
		if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
			response.writeHead(401).end();
			return;
		}
		if (busy || !browser) {
			response.writeHead(503).end();
			return;
		}
		busy = true;
		const closed = new AbortController();
		const timeout = AbortSignal.timeout(12_000);
		/** Cancels the capture when its trusted client releases the request. */
		const disconnect = () => closed.abort();
		response.once('close', disconnect);
		try {
			let input: Capture;
			try { input = await readCapture(request); }
			catch { response.writeHead(400).end(); return; }
			const png = await capture(browser, input, AbortSignal.any([closed.signal, timeout, shutdown.signal]));
			if (!response.destroyed) response.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length }).end(png);
		} catch {
			if (!response.destroyed) response.writeHead(timeout.aborted ? 504 : 502).end();
		} finally {
			response.removeListener('close', disconnect);
			busy = false;
		}
	}
	/** Begins owned browser cleanup on a process stop signal. */
	const stop = () => shutdown.abort();
	process.once('SIGTERM', stop);
	process.once('SIGINT', stop);
	try {
		browser = await chromium.connect(browserProcess.wsEndpoint());
		server.listen(port, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address() as AddressInfo;
		process.stdout.write('Notes capture worker ready at http://127.0.0.1:' + address.port + '\n');
		if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
	} finally {
		shutdown.abort();
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		try { await browser?.close(); }
		finally {
			await browserProcess.close();
			if (ownedChrome.exitCode === null && ownedChrome.signalCode === null) throw new Error('The owned capture browser did not close.');
		}
		process.off('SIGTERM', stop);
		process.off('SIGINT', stop);
	}
}

await main();
