import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createConnection } from 'mysql2/promise';
import { availablePort, notesFixtureBinaries, notesWebRoles, prepare, request, start, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goRoot, rustRoot, browserMode] = process.argv.slice(2);
assert.ok(goRoot && rustRoot && (browserMode === undefined || browserMode === '--browser'),
	'Usage: node --import tsx contracts/test-notes-page.mjs GO_CHECKOUT RUST_CHECKOUT [--browser]');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-rendered-pages-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { cwd: starter } = typescriptNotesProject();
const guide = JSON.parse(await readFile(resolve(starter, 'server/http/notes-guide.json'), 'utf8'));
const guideAssets = JSON.parse(await readFile(resolve(starter, 'server/http/notes-guide-assets.json'), 'utf8'));
const [guideStyle] = guideAssets.manifest['client/notes-guide/guide.css'];
const [articleStyle] = guideAssets.manifest['client/notes-guide/article.css'];
const guidePage = '/guide/notes-assistant';
const guideCache = 'public, max-age=300, stale-while-revalidate=3600';
const go = resolve(goRoot);
const rust = resolve(rustRoot);
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-page-'));
const password = 'disposable-server-rendering-password';
let admin, browser, page;

/** Reads actual document bytes before any browser script can run. */
async function readPage(origin, path, status, cookie) {
	const reply = await fetch(origin + path, {
		headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual', signal: AbortSignal.timeout(12_000),
	});
	assert.equal(reply.status, status, path);
	assert.match(reply.headers.get('content-type'), /^text\/html; charset=utf-8$/i);
	assert.equal(reply.headers.get('cache-control'), fixture.cacheControl);
	assert.equal(reply.headers.get('referrer-policy'), 'no-referrer');
	const document = await reply.text();
	assert.match(document, /^<!doctype html>/i);
	assert.ok(document.includes(`<meta name="robots" content="${fixture.robots}">`));
	assert.ok(document.includes('<a href="/notes/assistant.html">Notes assistant</a>'));
	assert.doesNotMatch(document, /<script\b/i);
	return document;
}

/** Confirms the browser DOM exposes the exact note text with scripting disabled. */
async function checkBrowser(origin, path, cookie, status, title, body) {
	await browser.clearCookies();
	if (cookie) {
		const separator = cookie.indexOf('=');
		await browser.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1),
			url: origin, httpOnly: true, sameSite: 'Lax' }]);
	}
	const response = await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
	assert.equal(response.status(), status);
	assert.equal(await page.title(), title);
	assert.equal(await page.getByRole('heading', { level: 1 }).textContent(), title);
	assert.equal(await page.getByRole('link', { name: 'Notes assistant' }).getAttribute('href'), '/notes/assistant.html');
	const note = page.locator('.note-body');
	if (body === undefined) assert.equal(await note.count(), 0);
	else {
		assert.equal(await note.textContent(), body);
		assert.equal(await note.locator('*').count(), 0);
	}
}

/** Verifies current authorization and markup through the normal Notes web routes. */
async function checkPages(origin, backend) {
	/** Creates a disposable account and returns its real session cookie. */
	async function register(name) {
		const response = await request(origin, '/api/register', 201, { method: 'POST',
			body: { email: `${name}@example.test`, name, password } });
		assert.ok(response.cookie);
		return response.cookie;
	}
	const owner = await register('page-owner');
	const other = await register('page-other');
	const saved = await request(origin, '/api/notes', 201, { method: 'POST', cookie: owner, body: fixture.note });
	const sibling = await request(origin, '/api/notes', 201, { method: 'POST', cookie: other, body: fixture.otherNote });
	const id = saved.data.note.id;
	const path = `/notes/${id}/view?source=fixture`;
	const [owned, foreign, missing, malformed, anonymous, separate] = await Promise.all([
		readPage(origin, path, 200, owner), readPage(origin, path, 404, other),
		readPage(origin, `/notes/${fixture.missingId}/view`, 404, other), readPage(origin, '/notes/not-an-id/view', 404, other),
		readPage(origin, path, 401), readPage(origin, `/notes/${sibling.data.note.id}/view`, 200, other),
	]);
	assert.ok(owned.includes('<title>Meeting &lt;notes&gt; &amp; café</title>'));
	assert.ok(owned.includes('Saved notes &lt;b&gt;stay plain&lt;/b&gt;.\nA second line, with tea &amp; cake.'));
	assert.ok(!owned.includes(fixture.otherNote.body));
	assert.ok(separate.includes(fixture.otherNote.body));
	assert.ok(!separate.includes('stay plain'));
	assert.ok(foreign.includes(`<title>${fixture.missingTitle}</title>`));
	assert.equal(foreign, missing);
	assert.equal(foreign, malformed);
	assert.ok(anonymous.includes(`<title>${fixture.signInTitle}</title>`));
	for (const privatePage of [foreign, anonymous]) {
		assert.ok(!privatePage.includes('stay plain'));
		assert.ok(!privatePage.includes(fixture.otherNote.body));
	}
	await checkGuidePages(origin, backend, owner);
	if (page) await checkBrowser(origin, path, owner, 200, fixture.note.title, fixture.note.body);
	await request(origin, `/api/notes/${id}`, 200, { method: 'PATCH', cookie: owner, body: { body: fixture.editedBody } });
	const edited = await readPage(origin, path, 200, owner);
	assert.ok(edited.includes(fixture.editedBody));
	assert.ok(!edited.includes('stay plain'));
	if (page) {
		await checkBrowser(origin, path, owner, 200, fixture.note.title, fixture.editedBody);
		await checkBrowser(origin, path, other, 404, fixture.missingTitle);
		await checkBrowser(origin, path, undefined, 401, fixture.signInTitle);
		const assistant = await page.request.get(origin + '/notes/assistant.html');
		assert.equal(assistant.status(), 200, 'The page links to the shipped Notes assistant');
	}
	await request(origin, '/api/logout', 200, { method: 'POST', cookie: other });
	assert.equal(await readPage(origin, path, 401, other), anonymous);
	await request(origin, `/api/notes/${id}`, 200, { method: 'DELETE', cookie: owner });
	assert.equal(await readPage(origin, path, 404, owner), missing);
}

/** Reads a guide response and keeps its status, headers and before-hydration markup together. */
async function readGuide(origin, path, status, options = {}) {
	const response = await fetch(origin + path, { ...options, redirect: 'manual', signal: AbortSignal.timeout(12_000) });
	assert.equal(response.status, status, path.slice(0, 150));
	assert.match(response.headers.get('content-type'), /^text\/html; charset=utf-8$/i);
	assert.equal(response.headers.get('cache-control'), status === 200 ? guideCache : 'no-store');
	assert.equal(response.headers.get('x-robots-tag'), status === 404 ? fixture.robots : null);
	assert.equal(response.headers.get('set-cookie'), null);
	return response.text();
}

/** Compares actual head elements independent of attribute ordering. */
function hasHeadTag(html, tagName, attributes) {
	const head = html.split('</head>', 1)[0];
	const tags = head.match(new RegExp(`<${tagName}\\b[^>]*>`, 'g')) ?? [];
	return tags.some(tag => Object.entries(attributes).every(([name, value]) => tag.includes(` ${name}="${value}"`)));
}

/** Checks public metadata, cache separation, and scoped fallback ownership on the same server. */
async function checkGuidePages(origin, backend, cookie) {
	const canonical = origin + guidePage;
	const [index, article, alias, missing, nested, long, signedIn, forwarded] = await Promise.all([
		readGuide(origin, '/guide', 200),
		readGuide(origin, guidePage, 200),
		readGuide(origin, guidePage + '/?source=fixture', 200),
		readGuide(origin, '/guide/unknown', 404),
		readGuide(origin, '/guide/unknown/nested', 404),
		readGuide(origin, '/guide/' + 'a'.repeat(4100), 404),
		readGuide(origin, guidePage, 200, { headers: { Cookie: cookie } }),
		readGuide(backend, guidePage, 200, { headers: { Host: 'untrusted.example.test', 'X-Forwarded-Host': 'untrusted.example.test' } }),
	]);
	assert.equal(article, alias);
	assert.equal(article, signedIn);
	assert.equal(article, forwarded);
	assert.equal(missing, nested);
	assert.equal(missing, long);
	assert.ok(index.includes(`<h1>${guide.index.title}</h1>`));
	assert.ok(index.includes(`<a href="${guidePage}">${guide.assistant.title}</a>`));
	assert.ok(hasHeadTag(index, 'link', { rel: 'canonical', href: origin + '/guide' }));
	assert.ok(hasHeadTag(index, 'meta', { property: 'og:type', content: 'website' }));
	assert.equal(index, await readGuide(origin, '/guide/', 200));
	assert.ok(article.includes(`<h1>${guide.assistant.title}</h1>`));
	for (const step of guide.assistant.steps) assert.ok(article.includes(`<li>${step}</li>`));
	assert.ok(hasHeadTag(article, 'link', { rel: 'canonical', href: canonical }));
	assert.ok(hasHeadTag(article, 'meta', { name: 'description', content: guide.assistant.description }));
	assert.ok(hasHeadTag(article, 'meta', { property: 'og:title', content: guide.assistant.title }));
	assert.ok(hasHeadTag(article, 'meta', { property: 'og:type', content: 'article' }));
	assert.ok(hasHeadTag(article, 'meta', { property: 'og:url', content: canonical }));
	const structured = article.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
	assert.ok(structured);
	assert.deepEqual(JSON.parse(structured[1]), {
		'@context': 'https://schema.org', '@type': 'Article', headline: guide.assistant.title,
		description: guide.assistant.description, mainEntityOfPage: canonical,
	});
	assert.equal((article.match(/<script\b/g) ?? []).length, 1);
	assert.ok(!article.includes('stay plain'));
	assert.ok(!article.includes('untrusted.example.test'));
	assert.ok(missing.includes(`<h1>${guide.missingTitle}</h1>`));
	assert.ok(hasHeadTag(missing, 'meta', { name: 'robots', content: fixture.robots }));
	assert.ok(!hasHeadTag(missing, 'link', { rel: 'canonical' }));
	assert.doesNotMatch(missing, /<script\b|og:title/);
	assert.equal(await readGuide(origin, guidePage, 200, { method: 'HEAD' }), '');
	assert.equal(await readGuide(origin, '/guide/unknown', 404, { method: 'HEAD' }), '');
	assert.ok(hasHeadTag(article, 'link', { rel: 'stylesheet', href: guideStyle }));
	assert.ok(hasHeadTag(article, 'link', { rel: 'stylesheet', href: articleStyle }));
	assert.ok(article.indexOf(guideStyle) < article.indexOf(articleStyle));
	for (const html of [index, missing]) {
		assert.ok(hasHeadTag(html, 'link', { rel: 'stylesheet', href: guideStyle }));
		assert.ok(!hasHeadTag(html, 'link', { rel: 'stylesheet', href: articleStyle }));
	}
	await checkGuideAssetDelivery(origin);
	const outside = await fetch(origin + '/api/guide/unknown', { signal: AbortSignal.timeout(12_000) });
	assert.equal(outside.status, 404);
	assert.ok(!outside.headers.get('content-type').startsWith('text/html'));
	assert.ok(!(await outside.text()).includes(guide.missingTitle));
	if (page) await checkGuideBrowser(origin, canonical);
}

/** Reads exact generated bytes through the same HTTP routes that the browser will use. */
async function checkGuideAssetDelivery(origin) {
	for (const [href, bytes] of Object.entries(guideAssets.files)) {
		const response = await fetch(origin + href, { signal: AbortSignal.timeout(12_000) });
		assert.equal(response.status, 200);
		assert.match(response.headers.get('content-type'), /^text\/css; charset=utf-8$/i);
		assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
		assert.equal(await response.text(), bytes);
		const head = await fetch(origin + href, { method: 'HEAD', signal: AbortSignal.timeout(12_000) });
		assert.equal(head.status, 200);
		assert.equal(head.headers.get('cache-control'), response.headers.get('cache-control'));
		assert.equal(await head.text(), '');
	}
	const missing = await fetch(origin + '/assets/notes-guide/missing-build.css', { signal: AbortSignal.timeout(12_000) });
	assert.equal(missing.status, 404);
	assert.equal(missing.headers.get('cache-control'), 'no-store');
	assert.match(missing.headers.get('content-type'), /^text\/plain/);
	assert.match(await missing.text(), /^Guide asset not found/);
}

/** Follows the actual rendered guide link and reads structured metadata with scripts disabled. */
async function checkGuideBrowser(origin, canonical) {
	await browser.clearCookies();
	const response = await page.goto(origin + '/guide', { waitUntil: 'domcontentloaded' });
	assert.equal(response.status(), 200);
	await page.getByRole('link', { name: guide.assistant.title }).click();
	await page.waitForURL(canonical);
	assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), guide.assistant.title);
	assert.deepEqual(await page.getByRole('listitem').allTextContents(), guide.assistant.steps);
	assert.equal(await page.locator('main').evaluate(element => getComputedStyle(element).maxWidth), '672px');
	assert.equal(await page.getByRole('listitem').nth(1).evaluate(element => getComputedStyle(element).marginBlockStart), '12px');
	assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), canonical);
	await page.getByRole('link', { name: 'Open Notes assistant' }).click();
	await page.waitForURL(origin + '/notes/assistant.html');
	await page.getByRole('link', { name: 'Guide', exact: true }).click();
	await page.waitForURL(origin + '/guide');
	assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), guide.index.title);
}

/** Verifies a real page navigation selects pretty JSON while a direct API request stays compact. */
async function checkBrowserJSON(origin) {
	const url = origin + '/api/config';
	const navigation = await page.goto(url, { waitUntil: 'domcontentloaded' });
	assert.equal(navigation.status(), 200);
	assert.equal(await navigation.request().headerValue('sec-fetch-mode'), 'navigate');
	const readable = (await navigation.text()).trim();
	const client = await page.request.get(url);
	assert.equal(client.status(), 200);
	const compact = (await client.text()).trim();
	assert.equal(readable, JSON.stringify(JSON.parse(compact), null, 2));
	assert.equal(compact, JSON.stringify(JSON.parse(compact)));
	assert.match(await navigation.headerValue('vary'), /\bsec-fetch-mode\b/i);
	assert.match(client.headers().vary, /\bsec-fetch-mode\b/i);
}

/** Migrates and serves exactly one edition against its own disposable schema and files. */
async function exercise(edition) {
	const schema = 'notes_page_' + randomBytes(6).toString('hex');
	const dataRoot = resolve(root, edition.name);
	await mkdir(dataRoot);
	const port = String(await availablePort());
	const useVite = Boolean(page && edition.name === 'TypeScript');
	const vitePort = useVite ? String(await availablePort()) : port;
	const origin = 'http://127.0.0.1:' + vitePort;
	const url = new URL(database);
	url.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}@tcp(127.0.0.1:${url.port || 3306})/${schema}?parseTime=true`;
	const env = {
		...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: port, APP_ORIGIN: origin,
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
		DB_CONNECTION: 'mariadb', DATABASE_URL: url.href, DB3_DEMO_DATABASE_URL: url.href, DB3_DATABASE_DSN: dsn,
		DB3_DEMO_PORT: port, DB3_DEMO_DATA_ROOT: dataRoot, DB3_NOTES_FILES: resolve(dataRoot, 'files'),
		DB3_DEMO_AI_MODE: 'simulated', OPENAI_API_KEY: '', DB3_AI_API_KEY: '', AI_PROVIDER_CHAIN: '',
		OPENROUTER_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: '', XAI_API_KEY: '', GOOGLE_AUTH_CLIENT_ID: '',
		QUEUE_WORKER: 'false', QUEUE_DRIVER: 'database', QUEUE_REDIS_URL: '',
		DB3_NOTES_QUEUE_URL: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '',
		DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', APPS_MANAGE_ONLINE: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_WORKSPACE_SUMMARY: '', DB3_NOTES_WEB_PUSH: '',
		DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '',
		PLATFORM_LOG_LEVEL: 'error', PLATFORM_LOG_FILE: '',
	};
	delete env.DB3_NOTES_FLOW_FILE;
	await admin.query('CREATE DATABASE ' + schema);
	let stop, stopVite;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start({ ...edition, env });
		if (useVite) {
			const require = createRequire(resolve(starter, 'package.json'));
			const vite = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
			stopVite = await start({ name: 'Notes Vite', command: process.execPath, cwd: starter, processGroup: true,
				args: [vite, '--configLoader', 'runner', '--port', vitePort],
				env: { ...env, DB3_ENVIRONMENT_MODE: 'development', DB3_DEV_API_PORT: port }, ready: 'Local:' });
		}
		await checkPages(origin, 'http://127.0.0.1:' + port);
		if (page) await checkBrowserJSON(origin);
		console.log(`${edition.name} rendered public guides and private Notes${page ? ' in the browser' : ''}`);
	} finally {
		try { await stopVite?.(); } finally {
			try { if (stop) assert.equal((await stop()).code, 0); } finally { await admin.query('DROP DATABASE ' + schema); }
		}
	}
}

try {
	const binaries = notesFixtureBinaries(go, rust, root);
	const rustBinary = resolve(root, 'db3-demo');
	await copyFile(binaries.rust, rustBinary, constants.COPYFILE_FICLONE);
	if (browserMode) {
		const { chromium } = await import('playwright');
		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
		browser = await chromium.launchPersistentContext(resolve(root, 'codex-notes-server-render-browser'), {
			executablePath, headless: true, javaScriptEnabled: false, viewport: { width: 390, height: 844 },
		});
		page = browser.pages()[0] ?? await browser.newPage();
		page.setDefaultTimeout(12_000);
	}
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306),
		user: decodeURIComponent(database.username), password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of notesWebRoles(go, rust, { ...binaries, rust: rustBinary })) {
		await verifyCompatibilityCase('requests.rendered-pages.v1', edition.name, () => exercise(edition));
	}
} finally {
	try { await browser?.close(); } finally {
		try { await admin?.end(); } finally { await rm(root, { recursive: true, force: true }); }
	}
}
