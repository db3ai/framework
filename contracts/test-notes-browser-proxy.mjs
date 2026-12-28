import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as requestHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import { startHttpServer, startSelfSignedHttpsServer } from '../packages/app/src/network/tests/support/localServer.ts';
import { bounded, notesFixtureBinaries, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...extra] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !extra.length, 'Usage: node --import tsx contracts/test-notes-browser-proxy.mjs GO_CHECKOUT RUST_CHECKOUT');
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const { cwd: ts } = typescriptNotesProject();
const fixture = JSON.parse(await readFile(new URL('fixtures/browser-network-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const root = await mkdtemp(join(tmpdir(), 'db3-notes-browser-proxy-'));
const localSockets = [];
let chrome;
let browser;
let streamClosed;
let forwardedCredentials = 0;

/** Serves a controlled rendered note, its browser redirect and its cancellable stream. */
function serveNote(request, response) {
	if (request.headers['proxy-authorization']) forwardedCredentials++;
	switch (request.url) {
		case '/start':
			response.writeHead(302, { location: '/note' }).end();
			break;
		case '/note':
			response.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'set-cookie': fixture.cookies.map(({ name, value }) => name + '=' + value + '; Path=/'),
			}).end('<!doctype html><title>' + fixture.title + '</title><main>' + fixture.content + '</main><img src="/optional-image.png">');
			break;
		case '/stream':
			response.once('close', () => streamClosed.resolve());
			response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			response.write('<!doctype html><title>Streaming local note</title>');
			break;
		default:
			response.writeHead(404).end();
	}
}

/** Opens one Notes proxy whose private settings and lifetime are carried on owned pipes. */
async function startProxy(edition, allowPrivate = false) {
	const args = allowPrivate ? [...edition.args, '--allow-private'] : edition.args;
	const child = spawn(edition.command, args, { cwd: edition.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
	const lines = createInterface({ input: child.stdout });
	let diagnostics = '';
	child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-1000); });
	child.stdin.on('error', () => undefined);
	const exit = once(child, 'close');
	let closed;
	/** Releases this child by closing only its owned input pipe. */
	async function stop() {
		if (closed) return closed;
		closed = (async () => {
			child.stdin.end();
			try {
				const [code, signal] = await bounded(exit, 5_000, edition.name + ' proxy shutdown');
				assert.equal(signal, null, edition.name + ' proxy was terminated');
				assert.equal(code, 0, edition.name + ' proxy exited unsuccessfully');
			} catch (error) {
				if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGKILL');
				await exit.catch(() => undefined);
				throw error;
			} finally {
				lines.close();
			}
		})();
		return closed;
	}
	try {
		const [line] = await bounded(Promise.race([
			once(lines, 'line'),
			exit.then(() => { throw new Error(edition.name + ' proxy exited before readiness. ' + diagnostics); }),
		]), 10_000, edition.name + ' proxy startup');
		let settings;
		try { settings = JSON.parse(line); } catch { throw new Error(edition.name + ' returned invalid browser settings'); }
		const endpoint = new URL(settings.server);
		assert.equal(endpoint.hostname, '127.0.0.1');
		assert.equal(settings.bypass, '<-loopback>');
		assert.ok(settings.username && settings.password);
		lines.close();
		child.stdout.resume();
		return { settings, stop };
	} catch (error) {
		await stop().catch(() => undefined);
		throw error;
	}
}

/** Checks that a client without the context credential cannot use the proxy. */
async function checkCredential(proxy, target) {
	const endpoint = new URL(proxy.server);
	const challenge = await new Promise((accept, reject) => {
		const outgoing = requestHttp({
			hostname: endpoint.hostname, port: endpoint.port, path: target,
			signal: AbortSignal.timeout(4_000),
		}, response => {
			response.resume();
			response.once('end', () => accept(response));
			response.once('error', reject);
		});
		outgoing.once('error', reject);
		outgoing.end();
	});
	assert.equal(challenge.statusCode, 407);
	assert.match(challenge.headers['proxy-authenticate'], /^Basic /i);
}

/** Creates a context on the owned Chrome process and applies its browser-side resource policy. */
async function contextFor(settings, localCertificate = false) {
	const context = await browser.newContext({
		proxy: settings, serviceWorkers: 'block', ignoreHTTPSErrors: localCertificate,
	});
	try {
		await context.routeWebSocket('**/*', socket => socket.close());
		await context.route('**/*', route => route.request().resourceType() === 'image'
			? route.abort('blockedbyclient')
			: route.continue());
		return context;
	} catch (error) {
		await context.close();
		throw error;
	}
}

/** Confirms native HTTP forwarding, redirects, cookies and opaque TLS in the real browser. */
async function exercise(edition, httpOrigin, httpsOrigin, http, https) {
	const guarded = await startProxy(edition);
	try {
		await checkCredential(guarded.settings, httpOrigin + '/blocked');
		const context = await contextFor(guarded.settings);
		try {
			const page = await context.newPage();
			for (const origin of [httpOrigin, httpsOrigin]) {
				await assert.rejects(page.goto(origin + '/blocked', { timeout: 8_000 }), /net::ERR_|navigation/);
			}
			assert.ok(!http.requests.includes('/blocked') && !https.requests.includes('/blocked'), 'private destination received a connection');
		} finally {
			await context.close();
		}
	} finally {
		await guarded.stop();
	}

	const local = await startProxy(edition, true);
	try {
		const strict = await contextFor(local.settings);
		try {
			const page = await strict.newPage();
			await assert.rejects(page.goto(httpsOrigin + '/start', { timeout: 8_000 }), /ERR_CERT_/,
				edition.name + ' proxy must preserve Chromium TLS verification');
		} finally {
			await strict.close();
		}
		const context = await contextFor(local.settings, true);
		try {
			const page = await context.newPage();
			for (const origin of [httpOrigin, httpsOrigin]) {
				const response = await page.goto(origin + '/start', { timeout: 8_000 });
				assert.equal(response.status(), 200, edition.name + ' browser navigation');
				assert.equal(new URL(page.url()).pathname, '/note');
				assert.equal(await page.title(), fixture.title);
				assert.equal(await page.locator('main').textContent(), fixture.content);
				const cookies = await context.cookies(origin);
				for (const cookie of fixture.cookies) {
					assert.ok(cookies.some(stored => stored.name === cookie.name && stored.value === cookie.value));
				}
			}
			assert.ok(!http.requests.includes('/optional-image.png') && !https.requests.includes('/optional-image.png'));
			streamClosed = Promise.withResolvers();
			await page.goto(httpsOrigin + '/stream', { waitUntil: 'commit', timeout: 8_000 });
			await local.stop();
			await bounded(streamClosed.promise, 5_000, edition.name + ' tunnel release');
		} finally {
			await context.close();
		}
	} finally {
		await local.stop();
	}
	assert.equal(forwardedCredentials, 0, edition.name + ' forwarded proxy credentials to the origin');
	console.log(edition.name + ' Notes browser transport passed authenticated HTTP, HTTPS, destination refusal and shutdown in Chromium.');
}

try {
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, root);
	const http = await startHttpServer(serveNote);
	localSockets.push(http);
	const https = await startSelfSignedHttpsServer(serveNote);
	localSockets.push(https);
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	chrome = await chromium.launchServer({
		headless: true, ...(executablePath ? { executablePath } : { channel: 'chrome' }),
		args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--disable-background-networking'],
	});
	browser = await chromium.connect(chrome.wsEndpoint());
	for (const edition of [
		{ name: 'TypeScript', command: process.execPath, args: ['--import', 'tsx', 'scripts/browser-proxy.ts'], cwd: ts },
		{ name: 'Go', command: goBinary, args: ['notes:browser-proxy'], cwd: go },
		{ name: 'Rust', command: rustBinary, args: ['notes:browser-proxy'], cwd: rust },
	]) {
		await verifyCompatibilityCase('requests.browser-proxy.v1', edition.name,
			() => exercise(edition, 'http://127.0.0.1:' + http.port, 'https://127.0.0.1:' + https.port, http, https));
	}
} finally {
	try {
		await browser?.close();
	} finally {
		try {
			if (chrome) {
				const child = chrome.process();
				// Verify the exact browser process and its automation profile belong to this launch.
				const profile = child.spawnargs.find(argument => argument.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
				await chrome.close();
				assert.ok(child.exitCode !== null || child.signalCode !== null, 'owned Chromium is still running');
				if (profile?.includes('playwright_chromiumdev_profile-')) await assert.rejects(access(profile), { code: 'ENOENT' });
			}
		} finally {
			const cleanup = await Promise.allSettled(localSockets.map(socket => socket.close()));
			await rm(root, { recursive: true, force: true });
			for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
		}
	}
}
