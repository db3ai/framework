import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'mysql2/promise';
import { WebSocket } from 'ws';
import { availablePort, bounded, notesFixtureBinaries, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const modes = new Set(options);
assert.ok(goCheckout && rustCheckout && options.length === modes.size && options.every(option => ['--browser', '--native-reload'].includes(option)),
	'Usage: node contracts/test-notes-vite-development.mjs GO_CHECKOUT RUST_CHECKOUT [--browser] [--native-reload]');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use disposable MariaDB on loopback.');
const { cwd: starter } = typescriptNotesProject();
const modules = process.env.DB3_NOTES_TEST_TYPESCRIPT_APP ? resolve(starter, 'node_modules')
	: fileURLToPath(new URL('../node_modules', import.meta.url));
const owner = { name: 'Development Notes', email: 'development@example.test', password: 'fixture-development-password' };
const note = { title: 'A saved development note', body: 'This private note survives a frontend edit.' };
const marker = 'Vite source edited while Notes was open';
const originalAppName = 'db3 Notes';
const initialAppName = 'Notes built from the edited checkout';
const reloadedAppName = 'Notes rebuilt while the preview was open';
const administrator = await createConnection({
	host: database.hostname, port: Number(database.port || 3306),
	user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000,
});
let browser, page;

/** Stages an editable native project or the smaller sources needed for the prebuilt frontend case. */
async function stageNative(source, target, { name, binary, compiledBinary, sourceDirectory, websocket }, native) {
	if (native) {
		const ignored = new Set(['.git', '.db3', 'node_modules', 'target', 'bin', 'var']);
		await cp(source, target, { recursive: true, filter: path => {
			if (path === source) return true;
			return !basename(path).startsWith('.env') && !ignored.has(relative(source, path).split('/')[0]);
		} });
	} else {
		await cp(resolve(source, 'db3'), resolve(target, 'db3'), { recursive: true, filter: path => basename(path) !== 'node_modules' });
		await cp(resolve(source, 'db3.app.json'), resolve(target, 'db3.app.json'));
		await cp(resolve(source, 'package.json'), resolve(target, 'package.json'));
		await cp(resolve(source, sourceDirectory), resolve(target, sourceDirectory), { recursive: true });
		if (name === 'Rust') {
			const passkeys = relative(source, resolve(source, sourceDirectory, '../assets/auth/passkeys.mjs'));
			for (const path of [websocket, passkeys]) {
				await mkdir(dirname(resolve(target, path)), { recursive: true });
				await cp(resolve(source, path), resolve(target, path));
			}
		}
	}
	await symlink(modules, resolve(target, 'node_modules'));
	await mkdir(dirname(resolve(target, binary)), { recursive: true });
	await copyFile(compiledBinary, resolve(target, binary), constants.COPYFILE_FICLONE);
}

/** Observes a process transition through its actual diagnostic output. */
async function outputIncludes(output, expected) {
	const ready = Promise.withResolvers();
	/** Recognizes the marker even when the launcher writes it in several chunks. */
	function received(chunk) {
		pending = (pending + chunk).slice(-8192);
		if (pending.includes(expected)) ready.resolve();
	}
	let pending = '';
	output.on('chunk', received);
	try { await bounded(ready.promise, 100_000, expected); }
	finally { output.off('chunk', received); }
}

/** Verifies compile failure, successful replacement and last-good rollback through the same origin. */
async function verifyNativeReload(native, directory, origin, cookie, noteID, appSocket, output) {
	const config = resolve(directory, native.config);
	const source = await readFile(config, 'utf8');
	const brokenBuild = outputIncludes(output, 'db3 native build could not be activated.');
	await writeFile(config, `${source}\n db3 native fixture deliberate syntax error!\n`);
	await brokenBuild;
	assert.equal((await request(origin, '/api/config', 200)).data.name, initialAppName);
	assert.equal(appSocket.readyState, WebSocket.OPEN, 'A compile failure keeps the old application socket connected.');
	assert.equal((await request(origin, `/api/notes/${noteID}`, 200, { cookie })).data.note.body, note.body);

	const ready = outputIncludes(output, 'db3 native web reloaded.');
	const browserReload = page?.waitForEvent('load', { timeout: 110_000 });
	void browserReload?.catch(() => {});
	await writeFile(config, source.replace(initialAppName, reloadedAppName));
	await ready;
	assert.equal((await request(origin, '/api/config', 200)).data.name, reloadedAppName);
	await browserReload;
	if (page) await page.getByText(note.title, { exact: true }).waitFor();

	const startup = resolve(directory, native.startup);
	const entry = await readFile(startup, 'utf8');
	assert.ok(entry.includes(native.anchor));
	const restored = outputIncludes(output, 'db3 native web restored.');
	await writeFile(startup, entry.replace(native.anchor, `${native.anchor}\n\t${native.failure}`));
	await restored;
	assert.equal((await request(origin, '/api/config', 200)).data.name, reloadedAppName);
	assert.equal((await request(origin, `/api/notes/${noteID}`, 200, { cookie })).data.note.body, note.body);
}

/** Creates one origin for the browser and a separate native backend port in the fixture. */
async function developmentEnvironment(schema, directory) {
	const port = String(await availablePort());
	const apiPort = String(await availablePort());
	assert.notEqual(port, apiPort);
	const url = new URL(database);
	url.pathname = '/' + schema;
	return {
		...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: port, DB3_DEV_API_PORT: apiPort,
		APP_ORIGIN: 'http://127.0.0.1:' + port, DB3_ENVIRONMENT_MODE: 'development',
		DATABASE_URL: url.href, DB_CONNECTION: 'mariadb', DB3_DEMO_DATABASE_URL: url.href,
		DB3_DATABASE_DSN: `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}@tcp(127.0.0.1:${url.port || 3306})/${schema}?parseTime=true`,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB3_DEMO_AI_MODE: 'simulated',
		DB3_DEMO_DATA_ROOT: resolve(directory, 'data'), DB3_NOTES_FILES: resolve(directory, 'files'),
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_QUEUE_URL: '',
		DB3_AI_API_KEY: '', OPENAI_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '', QUEUE_WORKER: 'false',
	};
}

/** Reads a successful document or source request without depending on browser state. */
async function sourceAt(origin, path, cookie) {
	const response = await fetch(origin + path, { headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(8000) });
	const text = await response.text();
	assert.equal(response.status, 200, `${path}: ${text.slice(0, 350)}`);
	return text;
}

/** Waits for an actual Vite or app WebSocket frame without polling the server. */
function frame(socket, predicate, label) {
	const ready = Promise.withResolvers();
	/** Resolves only on the protocol message this step is waiting for. */
	function message(bytes) {
		const payload = JSON.parse(bytes.toString());
		if (predicate(payload)) ready.resolve(payload);
	}
	socket.on('message', message);
	const disconnected = Promise.withResolvers();
	/** Fails promptly if the expected development event cannot arrive on this connection. */
	function closed() { disconnected.reject(new Error(`${label} socket closed.`)); }
	socket.once('close', closed);
	socket.once('error', disconnected.reject);
	return bounded(Promise.race([ready.promise, disconnected.promise]), 10_000, label).finally(() => {
		socket.off('message', message);
		socket.off('close', closed);
		socket.off('error', disconnected.reject);
	});
}

/** Opens the authenticated app in the fixture's dedicated browser context. */
async function openDevelopmentBrowser(origin, cookie, name) {
	await browser.clearCookies();
	const separator = cookie.indexOf('=');
	await browser.addCookies([{ url: origin, name: cookie.slice(0, separator), value: cookie.slice(separator + 1), httpOnly: true }]);
	const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
	assert.equal(response.status(), 200);
	if (name === 'Rust') await page.locator('html[data-hydrated=true]').waitFor({ state: 'attached' });
	await page.getByText(note.title, { exact: true }).waitFor();
}

/** Exercises development HTML, asset changes, authenticated API and the native WebSocket behind one origin. */
async function exercise({ name, directory, command, args, env, path, original, base, rendered, native }) {
	const output = new EventEmitter();
	const stop = await start({ name: name + ' development web', command, args, cwd: directory, env,
		ready: name === 'TypeScript' ? ['Local:', 'DB3 API ready.'] : 'db3 development ready at', processGroup: name === 'TypeScript',
		onOutput: line => {
			output.emit('chunk', line);
			if (process.env.DB3_VITE_FIXTURE_DEBUG) process.stdout.write(line);
		},
	}, native ? 160_000 : 55_000);
	const origin = env.APP_ORIGIN;
	const socketOrigin = origin.replace('http:', 'ws:');
	const sockets = [];
	try {
		const html = await sourceAt(origin, '/');
		assert.ok(html.includes(`${base}@vite/client`), `${name} includes the live client`);
		if (native) assert.equal((await request(origin, '/api/config', 200)).data.name, initialAppName);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: owner });
		const { data } = await request(origin, '/api/notes', 201, { method: 'POST', body: note, cookie });
		if (browser) await openDevelopmentBrowser(origin, cookie, name);
		const privatePage = await sourceAt(origin, `/notes/${data.note.id}/view`, cookie);
		assert.ok(privatePage.includes(note.body));
		await request(origin, '/api/notes', 403, { method: 'POST', body: note, cookie, requestOrigin: 'http://127.0.0.1:1' });
		const session = new WebSocket(socketOrigin + '/ws/notes', { origin, headers: { Cookie: cookie }, handshakeTimeout: 8_000 });
		sockets.push(session);
		await bounded(once(session, 'open'), 9_000, name + ' Notes WebSocket upgrade');

		const liveClient = await sourceAt(origin, base + '@vite/client');
		const token = /const wsToken = ["']([^"']+)["']/.exec(liveClient)?.[1];
		assert.ok(token, 'Vite includes its socket token in the authentic browser client.');
		assert.ok((await sourceAt(origin, base + path)).includes(original));
		const hmr = new WebSocket(`${socketOrigin}${base}?token=${encodeURIComponent(token)}`, 'vite-hmr', { origin, handshakeTimeout: 8_000 });
		sockets.push(hmr);
		await frame(hmr, payload => payload.type === 'connected', name + ' Vite WebSocket connection');
		const change = frame(hmr, payload => ['full-reload', 'update'].includes(payload.type), name + ' Vite source update');
		const file = resolve(directory, path);
		const contents = await readFile(file, 'utf8');
		assert.ok(contents.includes(original));
		await writeFile(file, contents.replace(original, marker));
		await change;
		assert.ok((await sourceAt(origin, base + path)).includes(marker));
		if (rendered) assert.ok((await sourceAt(origin, '/', cookie)).includes(marker), 'Vite SSR used the edited app without a native rebuild.');
		if (browser) {
			await page.getByText(marker).first().waitFor();
			if (name === 'Rust') await page.locator('html[data-hydrated=true]').waitFor({ state: 'attached' });
			await page.getByText(note.title, { exact: true }).waitFor();
		}
		assert.ok((await sourceAt(origin, `/notes/${data.note.id}/view`, cookie)).includes(note.body));
		console.log(`${name} Notes kept one development origin for live modules, private pages and WebSockets through a source edit.`);
		if (native) {
			await verifyNativeReload(native, directory, origin, cookie, data.note.id, session, output);
			console.log(`${name} Notes rebuilt after a source edit, kept serving through a compiler failure and restored its previous build after a startup failure.`);
		}
	} finally {
		for (const socket of sockets) socket.terminate();
		assert.equal((await stop()).code, 0);
	}
}

/** Runs one edition in a source copy, dropping only its owned schema and workspace afterward. */
async function verify(edition) {
	const { name, source, binary, migrate, path, original, base, rendered } = edition;
	const native = modes.has('--native-reload') ? edition.native : undefined;
	const directory = await mkdtemp(name === 'TypeScript' ? resolve(dirname(starter), '.db3-vite-notes-') : resolve(tmpdir(), 'db3-vite-notes-'));
	const schema = 'db3_notes_vite_' + randomBytes(8).toString('hex');
	try {
		await administrator.query('CREATE DATABASE ' + schema);
		if (name === 'TypeScript') {
			await cp(starter, directory, { recursive: true, filter: file => !['node_modules', '.db3', 'dist', 'dist-server'].includes(basename(file)) && !basename(file).startsWith('.env') });
			await symlink(modules, resolve(directory, 'node_modules'));
		} else {
			await stageNative(source, directory, edition, native);
		}
		const env = await developmentEnvironment(schema, directory);
		if (native) {
			const config = resolve(directory, native.config);
			const contents = await readFile(config, 'utf8');
			assert.ok(contents.includes(originalAppName));
			await writeFile(config, contents.replace(originalAppName, initialAppName));
			if (name === 'Rust') {
				env.CARGO_BUILD_BUILD_DIR = resolve(source, process.env.CARGO_TARGET_DIR || 'target');
				env.CARGO_TARGET_DIR = resolve(directory, 'target');
			}
		}
		prepare(name + ' Notes development migration', binary ?? 'npm', migrate, directory, env);
		const args = name === 'TypeScript' ? ['--import', 'tsx', 'scripts/dev.mjs'] : ['db3/dev/notes.mjs', ...(native ? [] : ['--prebuilt'])];
		await exercise({ name, directory, command: process.execPath, args, env, path, original, base, rendered, native });
	} finally {
		try { await administrator.query('DROP DATABASE IF EXISTS ' + schema); }
		finally { await rm(directory, { recursive: true, force: true }); }
	}
}

const buildRoot = await mkdtemp(resolve(tmpdir(), 'db3-vite-build-'));
try {
	const go = resolve(goCheckout);
	const rust = resolve(rustCheckout);
	const { go: goBinary, rust: rustBinary } = notesFixtureBinaries(go, rust, buildRoot);
	const rustSource = existsSync(resolve(rust, 'apps/demo/client')) ? 'apps/demo/' : '';
	if (modes.has('--browser')) {
		const { chromium } = await import('playwright');
		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
		browser = await chromium.launchPersistentContext(resolve(buildRoot, 'codex-notes-vite-browser'), {
			...(executablePath ? { executablePath } : { channel: 'chrome' }), headless: true,
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(12_000);
	}
	for (const edition of [
		{ name: 'Go', source: go, binary: './bin/db3-notes', compiledBinary: goBinary, migrate: ['-migrate'],
			sourceDirectory: 'apps/notes/web', path: 'apps/notes/web/notes.mjs', original: 'Ask about this note', base: '/_db3/vite/',
			native: { config: 'apps/notes/http.go', startup: 'apps/notes/launcher/launcher.go',
				anchor: 'func RunWithDrivers(drivers Drivers) (runErr error) {', failure: 'return errors.New("native development startup fixture")' } },
		{ name: 'Rust', source: rust, binary: './target/debug/db3-demo', compiledBinary: rustBinary, migrate: ['--migrate'],
			sourceDirectory: rustSource + 'client', path: rustSource + 'client/app.js',
			websocket: rustSource ? 'packages/app/src/websocket/client.js' : 'framework-preview/client.js',
			original: 'Rust backend online', base: '/_db3/vite/', rendered: true,
			native: { config: rustSource + 'src/routes.rs', startup: rustSource + 'src/main.rs',
				anchor: 'fn main() -> std::process::ExitCode {', failure: 'return std::process::ExitCode::FAILURE;' } },
		{ name: 'TypeScript', migrate: ['run', 'db:migrate'], path: 'client/App.vue', original: 'Ask about this note', base: '/' },
	]) {
		await verifyCompatibilityCase('requests.live-assets.v1', edition.name, () => verify(edition));
	}
} finally {
	try { await browser?.close(); }
	finally {
		try { await administrator.end(); }
		finally { await rm(buildRoot, { recursive: true, force: true }); }
	}
}
