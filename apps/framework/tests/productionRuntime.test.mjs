import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDocsServer } from '../dist/runtime/index.js';

/**
 * Exercises built SSR with the same entry point and dependencies as production.
 *
 * The image runs this test after installing its isolated runtime lockfile, so an
 * accidental import of a build-only framework dependency fails before promotion.
 */
test('the production runtime serves health, canonical feature documentation and unknown routes', async context => {
	const previousRevision = process.env.DOCS_RELEASE_REVISION;
	process.env.DOCS_RELEASE_REVISION = 'verified-docs-revision';
	context.after(() => { if (previousRevision === undefined) delete process.env.DOCS_RELEASE_REVISION; else process.env.DOCS_RELEASE_REVISION = previousRevision; });
	const server = await createDocsServer({ root: fileURLToPath(new URL('..', import.meta.url)), mode: 'production', logger: false, origin: 'https://db3.ai' });
	/** Releases the real SSR host after success or assertion failure. */
	context.after(async () => { await server.close(); });
	const health = await server.inject('/framework/healthz');
	assert.equal(health.statusCode, 200);
	assert.deepEqual(health.json(), { status: 'ready', revision: 'verified-docs-revision' });
	const guide = await server.inject('/framework/docs/apps');
	assert.equal(guide.statusCode, 200);
	assert.match(guide.body, /Create a sub app/);
	assert.ok(guide.body.includes('<pre class="docs-code"') && guide.body.includes('<span class="hljs-'), 'Article syntax is visible before hydration.');
	assert.match(guide.body, /<link rel="canonical" href="https:\/\/db3\.ai\/framework\/docs\/apps">/);
	assert.match(guide.body, /<link rel="icon"[^>]*href="\/framework\/images\/db3-icon\.svg"/);
	assert.match(guide.body, /<a [^>]*href="https:\/\/db3\.ai\/"[^>]*aria-label="db3\.ai homepage"/);
	assert.match(guide.body, /<use [^>]*href="\/framework\/images\/db3-wordmark\.svg#wordmark"/);
	for (const file of ['db3-wordmark.svg', 'db3-icon.svg']) {
		const image = await server.inject(`/framework/images/${file}`);
		assert.equal(image.statusCode, 200, file);
		assert.match(image.headers['content-type'] ?? '', /image\/svg\+xml/);
	}
	const asset = guide.body.match(/src="(\/framework\/assets\/[^" ]+\.js)"/)?.[1];
	assert.ok(asset, 'Built HTML references the framework browser bundle.');
	assert.equal((await server.inject(asset)).statusCode, 200);
	const stylesheets = Array.from(guide.body.matchAll(/href="(\/framework\/assets\/[^" ]+\.css)"/g), match => match[1]);
	assert.ok(stylesheets.length, 'Built HTML links its stylesheets before client hydration.');
	let styles = '';
	for (const stylesheet of stylesheets) {
		const css = await server.inject(stylesheet);
		assert.equal(css.statusCode, 200);
		assert.match(css.headers['content-type'] ?? '', /text\/css/);
		styles += css.body;
	}
	assert.match(styles, /\.docs-header\s*\{/);
	assert.doesNotMatch(styles, /url\(["']?data:font\//, 'Font URLs must follow the same-origin policy.');
	assert.match(styles, /plus-jakarta-sans-latin-ext-/, 'Extended glyphs remain available on demand.');
	const landing = await server.inject('/framework');
	assert.equal(landing.statusCode, 200);
	assert.match(landing.body, /href="\/framework\/docs\/welcome"/);
	assert.equal(landing.body.match(/as="font"/g)?.length, 1, 'Preload only the primary font.');
	assert.match(landing.body, /plus-jakarta-sans-latin-wght-/);
	assert.match(guide.body, /href="\/framework\/assets\/articleReader-[^"]+\.js"/, 'Direct article visits preload the reader.');
	for (const path of ['/framework', '/framework/learn']) {
		const page = path === '/framework' ? landing : await server.inject(path);
		const scripts = new Set(Array.from(page.body.matchAll(/(?:src|href)="(\/framework\/assets\/[^" ]+\.js)"/g), match => match[1]));
		assert.ok(scripts.size, path);
		let bytes = 0;
		for (const file of scripts) {
			assert.doesNotMatch(file, /articleReader|editionGuides|EditionApp/, path);
			const script = await server.inject(file);
			assert.equal(script.statusCode, 200, file);
			bytes += script.rawPayload.length;
		}
		assert.ok(bytes < 450_000, `${path} referenced ${bytes} bytes of initial JavaScript`);
	}
	for (const name of ['processes', 'terminals', 'servers', 'routes']) {
		const screenshot = await server.inject(`/framework/images/dock/${name}.png`);
		assert.equal(screenshot.statusCode, 200);
		assert.match(screenshot.headers['content-type'] ?? '', /image\/png/);
		assert.equal(screenshot.rawPayload.readUInt32BE(0), 0x89504e47);
	}
	const dock = await server.inject('/framework/docs/dock');
	assert.equal(dock.statusCode, 200);
	assert.match(dock.body, /src="\/framework\/images\/dock\/processes\.png"/);
	assert.equal((await server.inject('/')).statusCode, 404);
	assert.equal((await server.inject('/assets/missing.js')).statusCode, 404);
	const missing = await server.inject('/framework/docs/unknown-release-check');
	assert.equal(missing.statusCode, 404);
	assert.equal(missing.headers['x-robots-tag'], 'noindex, nofollow');
});


/** Covers the canonical HTML, Markdown and discovery paths used by the exported website. */
test('the developer preview guides retain matching sections and working links', async context => {
	const server = await createDocsServer({ root: fileURLToPath(new URL('..', import.meta.url)), mode: 'production', logger: false, origin: 'https://db3.ai' });
	/** Close the test-owned documentation HTTP server. */
	context.after(() => server.close());
	const landing = await server.inject('/framework');
	const entries = Array.from(landing.body.matchAll(/href="(\/framework\/docs\/(?:typescript|go|rust|python)\/[^"]+\/getting-started)"/g), match => match[1]);
	assert.equal(new Set(entries).size, 4);
	const sections = ['getting-started', 'handle-requests', 'handle-data', 'realtime', 'workflows', 'cloud', 'ai', 'authentication-and-security'];
	const sitemap = await server.inject('/framework/sitemap.xml');
	const catalogue = await server.inject('/framework/llms.txt');
	for (const guide of new Set(entries)) {
		const base = guide.slice(0, guide.lastIndexOf('/') + 1);
		const index = await server.inject(base + 'llms.txt');
		assert.equal(index.statusCode, 200);
		assert.ok(catalogue.body.includes(base + 'llms.txt'));
		for (const section of sections) {
			const path = base + section;
			const html = await server.inject(path);
			const md = await server.inject(path + '.md');
			assert.equal(html.statusCode, 200, path);
			assert.equal(md.statusCode, 200, path);
			if (md.body.includes('```')) {
				assert.ok(html.body.includes('<pre class="docs-code"') && html.body.includes('<span class="hljs-'), path);
			}
			assert.match(md.headers['content-type'], /text\/markdown/);
			assert.ok(html.body.includes(`rel="canonical" href="https://db3.ai${path}"`), path);
			assert.match(html.body, /aria-label="Framework language"/);
			assert.ok(index.body.includes(path + '.md'), path);
			assert.ok(sitemap.body.includes(path + '</loc>'), path);
		}
	}
	const missing = await server.inject('/framework/docs/go/unknown-preview/getting-started');
	assert.equal(missing.statusCode, 404);
});

test('service pages, release navigation and agent feeds stay on the selected version', async context => {
	const server = await createDocsServer({ root: fileURLToPath(new URL('..', import.meta.url)), mode: 'production', logger: false, origin: 'https://db3.ai' });
	context.after(() => server.close());
	const home = await server.inject('/framework/docs');
	assert.equal(home.statusCode, 200);
	assert.match(home.body, /Follow a request through the app/);
	for (const edition of ['go/0.2.0', 'rust/0.2.0', 'typescript/0.2.0', 'go/0.1.0', 'rust/0.1.0', 'typescript/0.1.0', 'typescript/v0.2.0', 'typescript/v0.1.2', 'typescript/v0.1.1', 'typescript/v0.1.0']) {
		const base = '/framework/docs/' + edition + '/';
		const page = await server.inject(base + 'app');
		const md = await server.inject(base + 'app.md');
		const index = await server.inject(base + 'llms.txt');
		assert.equal(page.statusCode, 200);
		assert.ok(page.body.includes('rel="canonical" href="https://db3.ai' + base + 'app"'));
		assert.ok(page.body.includes('aria-label="Framework language"'));
		assert.ok(page.body.includes(base + 'guide-api'));
		assert.ok(md.body.includes(base + 'guide-api.md'));
		assert.ok(index.body.includes(base + 'app.md'));
	}
	for (const language of ['go', 'rust']) {
		const queue = await server.inject('/framework/docs/' + language + '/0.1.0/queue-overview.md');
		assert.equal(queue.statusCode, 200);
		assert.match(queue.body, /### Run a Redis-backed queue/);
		assert.match(queue.body, /edition-contracts-[a-f0-9]+\.md#shared-redis-queue/);
	}
	for (const language of ['go', 'rust']) {
		const cloud = await server.inject('/framework/docs/' + language + '/0.2.0/cloud.md');
		assert.match(cloud.body, /hosted Cloud agent currently reads TypeScript database queues only/);
	}
	const contractPaths = new Set();
	for (const version of ['0.1.0', '0.2.0']) {
		const index = await server.inject('/framework/docs/go/' + version + '/llms.txt');
		const [path] = index.body.match(/\/framework\/docs\/edition-contracts-[a-f0-9]+\.md/);
		contractPaths.add(path);
		const reference = await server.inject(path);
		assert.equal(reference.statusCode, 200);
		if (version === '0.2.0') {
			assert.match(reference.body, /### Generate a background job/);
			assert.match(reference.body, /### Link related records/);
		}
	}
	assert.equal(contractPaths.size, 2);
	const queue = await server.inject('/framework/docs/typescript/v0.1.2/queue-overview.md');
	assert.equal(queue.statusCode, 200);
	assert.match(queue.body, /TypeScript App 0\.1\.2 shares ordinary Redis jobs/);
	const legacy = await server.inject('/framework/docs/typescript/v0.1.1/queue-overview.md');
	assert.equal(legacy.statusCode, 200);
	assert.doesNotMatch(legacy.body, /TypeScript App 0\.1\.2/);
	for (const path of ['typescript/v0.1.1/dock', 'typescript/v0.1.0/dock.md', 'typescript/v9.0.0/app', 'go/0.1.0/missing']) {
		assert.equal((await server.inject('/framework/docs/' + path)).statusCode, 404, path);
	}
});

/** The shared reader must be navigable before hydration, including on a preview gap. */
test('the selected topic, chapter, adjacent pages and print volume agree across readers', async context => {
	const server = await createDocsServer({ root: fileURLToPath(new URL('..', import.meta.url)), mode: 'production', logger: false });
	context.after(() => server.close());
	for (const edition of ['', 'typescript/v0.2.0/', 'typescript/0.2.0/', 'go/0.2.0/', 'rust/0.2.0/', 'python/0.1.0a1/']) {
		const base = '/framework/docs/' + edition;
		const page = await server.inject(base + 'ai-agents');
		assert.equal(page.statusCode, 200);
		assert.match(page.body, /aria-current="location"[^>]*><span[^>]*>08<\/span>\s*AI/);
		assert.doesNotMatch(page.body, /aria-label="Find a topic"/);
		assert.match(page.body, /aria-label="Search documentation"/);
		for (const name of ['docs-header', 'docs-workspace', 'docs-sidebar', 'docs-article', 'docs-context-rail']) {
			assert.equal(page.body.split('class="' + name + '"').length, 2, base + name);
		}
		assert.ok(page.body.includes('href="' + base + 'ai-agents.md"'), base);
		assert.ok(page.body.includes('href="' + base + 'ai-agents" data-docs-navigation aria-current="page"'), base);
		assert.ok(page.body.includes('rel="prev" href="' + base + 'ai"'));
		assert.ok(page.body.includes('rel="next" href="' + base + 'ai-conversations"'));
		assert.ok(page.body.includes('href="' + base + 'book"'));
		const book = await server.inject(base + 'book');
		assert.equal(book.statusCode, 200);
		assert.equal(book.body.match(/class="book-chapter"/g)?.length, 11);
		assert.match(book.body, /class="book-flow"/);
		assert.match(book.body, /id="cover"/);
		assert.match(book.body, /Print or save PDF/);
		assert.match(book.body, /href="#chapter-8"/);
		assert.doesNotMatch(book.body, /aria-label="Find a topic"/);
	}
	assert.equal((await server.inject('/framework/docs/python/0.2.0/book')).statusCode, 404);
});
