import { guardedFetch } from '../guardedFetch';
import { readResponseBytes } from '../readResponseBody';
import { startBrowserProxy } from './GuardedBrowserProxy';

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d4948445200000280000001e0', 'hex');
const maximumBytes = 2 << 20;

/** Application-owned browser worker connection and optional destination scope. */
export interface BrowserCaptureOptions {
	workerOrigin: string;
	token: string;
	allowedOrigin?: string;
}

/** Safe capture failure for an HTTP route or job result. */
export class BrowserCaptureError extends Error {
	/** Identifies the admission or capture failure without including a target URL. */
	constructor(readonly code: 'invalid' | 'destination' | 'size' | 'timeout' | 'unavailable') {
		super('Browser capture failed.');
	}
}

/** Runs one bounded capture through a private, supervised Chromium worker. */
export class BrowserCapture {
	readonly #worker: string;
	readonly #token: string;
	readonly #origin?: string;
	readonly #allowPrivate: boolean;

	/** Validates the trusted worker configuration before any browser work starts. */
	constructor(options: BrowserCaptureOptions) {
		const worker = URL.parse(options.workerOrigin);
		if (!worker?.port || options.workerOrigin !== 'http://127.0.0.1:' + worker.port ||
			!/^[A-Za-z0-9_-]{32,256}$/.test(options.token)) throw new Error('Configure a loopback capture worker and service token.');
		this.#worker = worker.origin;
		this.#token = options.token;
		const origin = options.allowedOrigin === undefined ? undefined : URL.parse(options.allowedOrigin);
		if (options.allowedOrigin !== undefined && (!origin || origin.origin !== options.allowedOrigin ||
			!['http:', 'https:'].includes(origin.protocol))) throw new Error('Choose one HTTP(S) origin for the capture.');
		this.#origin = origin?.origin;
		this.#allowPrivate = !!origin && ['127.0.0.1', '[::1]'].includes(origin.hostname);
	}

	/** Captures one viewport and releases the browser proxy on success, failure or cancellation. */
	async capture(raw: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
		const target = URL.parse(raw);
		if (!target || Buffer.byteLength(raw) > 2048 || !['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
			throw new BrowserCaptureError('invalid');
		}
		if (this.#origin && target.origin !== this.#origin) throw new BrowserCaptureError('destination');
		const timeout = AbortSignal.timeout(15_000);
		let blocked = false;
		const proxy = await startBrowserProxy({
			allowPrivate: this.#allowPrivate, allowedOrigin: this.#origin, requestTimeoutMs: 15_000,
			onBlocked: () => { blocked = true; },
		}).catch(() => { throw new BrowserCaptureError('unavailable'); });
		let response: Response | undefined;
		try {
			({ response } = await guardedFetch(this.#worker + '/capture', {
				allowPrivate: true, allowedOrigin: this.#worker, maxRedirects: 0,
				init: {
					method: 'POST', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
					headers: { authorization: 'Bearer ' + this.#token, 'content-type': 'application/json' },
					body: JSON.stringify({ url: raw, origin: this.#origin, proxy: proxy.settings }),
				},
			}));
			if (response.status === 504) throw new BrowserCaptureError('timeout');
			if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new BrowserCaptureError('unavailable');
			const bytes = Buffer.from(await readResponseBytes(response, Math.min(limit, maximumBytes)));
			if (!bytes.subarray(0, pngHeader.length).equals(pngHeader)) throw new BrowserCaptureError('unavailable');
			return bytes;
		} catch (error) {
			if (blocked) throw new BrowserCaptureError('destination');
			if (timeout.aborted) throw new BrowserCaptureError('timeout');
			if (error instanceof BrowserCaptureError) throw error;
			if (error instanceof RangeError) throw new BrowserCaptureError('size');
			throw new BrowserCaptureError('unavailable');
		} finally {
			proxy.close();
			await response?.body?.cancel().catch(() => undefined);
		}
	}
}
