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
			assert.doesNotMatch(file, /articleReader/, path);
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
