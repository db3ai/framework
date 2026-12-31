import assert from 'node:assert/strict';
import { request } from '../notes-process-fixture.mjs';

/** Sets the real session cookie on the dedicated test browser and opens the host panel. */
async function openPanel(browser, origin, cookie) {
	const separator = cookie.indexOf('=');
	await browser.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin, httpOnly: true }]);
	const [page] = browser.pages();
	await page.goto(origin + '/notes/features.html');
	return page;
}

/** Reads a packaged file with the provided session, retaining its real content type. */
async function readAsset(origin, path, status, cookie) {
	const response = await fetch(origin + path, {
		headers: cookie ? { Cookie: cookie } : {},
		signal: AbortSignal.timeout(5_000),
	});
	const body = await response.arrayBuffer();
	assert.equal(response.status, status, path);
	return { response, body };
}

/** Verifies the manifest, compiled resource bytes, and optional real browser mount. */
export async function installedClient(origin, cookie, fixture, version, browser) {
	await request(origin, '/api/app-clients', 401);
	const { data: { apps } } = await request(origin, '/api/app-clients', 200, { cookie });
	assert.equal(apps.length, 1);
	const [app] = apps;
	const prefix = app.entry.slice(0, -fixture.client.entry.length);
	assert.equal(app.id, fixture.id);
	assert.equal(app.name, fixture.name);
	assert.equal(app.version, version);
	assert.equal(app.entry, prefix + fixture.client.entry);
	assert.equal(prefix.slice(0, -65), `/assets/app-clients/${fixture.id}/${version}/`);
	assert.match(prefix.slice(-65), /^[a-f0-9]{64}\/$/);
	assert.deepEqual(app.styles, fixture.client.styles.map(path => prefix + path));
	assert.deepEqual(app.navigation, fixture.client.navigation);
	assert.deepEqual(Object.keys(app).sort(), ['entry', 'id', 'name', 'navigation', 'styles', 'version']);
	await readAsset(origin, app.entry, 401);
	for (const [path, type] of [
		[app.entry, 'text/javascript; charset=utf-8'],
		[app.styles[0], 'text/css; charset=utf-8'],
		[prefix + fixture.client.files[0], 'text/javascript; charset=utf-8'],
		[prefix + fixture.client.files[1], 'image/png'],
	]) {
		const { response, body } = await readAsset(origin, path, 200, cookie);
		assert.equal(response.headers.get('content-type'), type);
		assert.match(response.headers.get('cache-control'), /no-store/);
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		assert.ok(body.byteLength > 0);
	}
	if (browser) await mountInBrowser(browser, origin, cookie, fixture, version);
	return app;
}

/** Checks lazy JS and CSS loading, authenticated application data, and navigation cleanup. */
async function mountInBrowser(browser, origin, cookie, fixture, version) {
	const [page] = browser.pages();
	const resources = [];
	/** Counts package files requested by this owned page before and after navigation. */
	function observe(download) {
		if (new URL(download.url()).pathname.startsWith('/assets/app-clients/')) resources.push(download.url());
	}
	page.on('request', observe);
	try {
		await openPanel(browser, origin, cookie);
		const overview = page.getByRole('link', { name: fixture.client.navigation[0].label });
		await overview.waitFor();
		assert.deepEqual(resources, [], 'Browsing the catalogue should leave the feature unloaded.');
		await overview.click();
		const heading = page.getByRole('heading', { name: fixture.label });
		await heading.waitFor();
		assert.equal(await heading.evaluate(element => getComputedStyle(element).color), fixture.accent);
		await page.getByText(version + ' · 1 owned note', { exact: true }).waitFor();
		await page.waitForFunction(() => document.querySelector('#feature-panel').shadowRoot.querySelector('img')?.naturalWidth === 1);
		await page.evaluate(() => {
			document.addEventListener('db3-fixture-label-disposed', () => {
				document.documentElement.dataset.fixtureDisposed = 'true';
			}, { once: true });
		});
		await page.getByRole('link', { name: fixture.client.navigation[1].label }).click();
		await page.getByRole('heading', { name: fixture.client.navigation[1].label }).waitFor();
		await page.locator('html[data-fixture-disposed="true"]').waitFor({ state: 'attached' });
	} finally {
		page.off('request', observe);
		await page.goto('about:blank');
	}
}

/** Confirms an unadmitted release exposes neither navigation nor previously served files. */
export async function unavailableClient(origin, cookie, previous) {
	const { data } = await request(origin, '/api/app-clients', 200, { cookie });
	assert.deepEqual(data, { apps: [] });
	if (previous) await readAsset(origin, previous.entry, 404, cookie);
}

/** Confirms the upgraded process serves only the browser files for its selected release. */
export function retiredEntry(origin, cookie, previous) {
	return readAsset(origin, previous.entry, 404, cookie);
}
