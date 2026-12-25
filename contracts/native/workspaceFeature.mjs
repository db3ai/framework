import assert from 'node:assert/strict';
import { expectedNavigation } from '../app-navigation.mjs';
import { request } from '../notes-process-fixture.mjs';
import { navigationTable } from './featurePackages.mjs';

const workspacePath = '/api/note-workspaces';

/** Provisions the shared fixture's real viewers and returns their verified identities and sessions. */
export async function registerNavigationViewers(origin, fixture) {
	const accounts = new Map();
	for (const viewer of fixture.viewers) {
		const { cookie } = await request(origin, '/api/register', 201, {
			method: 'POST',
			body: { name: viewer.name, email: `labels-${viewer.name}@example.test`, password: 'feature-label-test-password' },
		});
		assert.ok(cookie);
		const { data } = await request(origin, '/api/me', 200, { cookie });
		assert.ok(data.user.id);
		accounts.set(viewer.name, { ...viewer, cookie, id: data.user.id });
	}
	return accounts;
}

/** Stores each viewer's app-owned display preference in the installed feature database. */
export async function seedNavigation(sql, accounts) {
	for (const viewer of accounts.values()) {
		await sql.query('INSERT INTO ?? (id, badge_count, mode) VALUES (?, ?, ?)', [navigationTable, viewer.id, viewer.count, viewer.mode]);
	}
}

/** Checks all viewer outcomes concurrently through the authenticated navigation route. */
export async function verifyNavigation(origin, fixture, accounts) {
	await request(origin, '/api/app-navigation', 401);
	await Promise.all([...accounts.values()].map(async viewer => {
		const query = new URLSearchParams({ actor: accounts.get('owner').id, organisationId: 'browser-supplied' });
		const result = await request(origin, '/api/app-navigation?' + query, 200, { cookie: viewer.cookie });
		assert.deepEqual(result.data, expectedNavigation(fixture, viewer), 'navigation for ' + viewer.name);
		assert.match(result.headers.get('cache-control'), /no-store/);
	}));
}

/** Creates one workspace through the authenticated host directory. */
async function workspace(origin, cookie, name) {
	const { data } = await request(origin, workspacePath, 201, { method: 'POST', cookie, body: { name } });
	return data.workspace;
}

/** Checks access to one exact browser asset without assuming its media type. */
async function asset(origin, path, status, cookie) {
	const result = await fetch(origin + path, { headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(5000) });
	await result.arrayBuffer();
	assert.equal(result.status, status, path);
	if (status === 200) assert.match(result.headers.get('cache-control'), /no-store/);
}

/** Exercises effective activation, separate workspace ownership, browser data and subsequent withdrawal. */
export async function verifyWorkspaceFeature(origin, fixture, accounts, browser) {
	const example = fixture.workspace;
	const owner = accounts.get('owner');
	const other = accounts.get('other');
	const active = await workspace(origin, owner.cookie, example.name);
	const sibling = await workspace(origin, owner.cookie, example.otherName);
	const foreign = await workspace(origin, other.cookie, example.foreignName);
	const base = `${workspacePath}/${active.id}`;
	const { data: directory } = await request(origin, workspacePath, 200, { cookie: owner.cookie });
	assert.deepEqual(directory.workspaces, [active, sibling]);
	await request(origin, base + '/app-navigation', 404, { cookie: other.cookie });
	await request(origin, `${workspacePath}/${foreign.id}/app-clients`, 404, { cookie: owner.cookie });
	const before = await request(origin, base + '/app-navigation', 200, { cookie: owner.cookie });
	assert.deepEqual(before.data, expectedNavigation(fixture, owner, true));
	await request(origin, base + '/plugin', 200, { method: 'PUT', cookie: owner.cookie, body: { active: true } });
	const scoped = await request(origin, base + '/app-navigation', 200, { cookie: owner.cookie });
	const expected = expectedNavigation(fixture, owner, true);
	expected.apps.push({ appId: example.appId, name: 'Workspace Notes', items: [example.navigation] });
	assert.deepEqual(scoped.data, expected);
	assert.match(scoped.headers.get('cache-control'), /no-store/);
	const { data: clients } = await request(origin, base + '/app-clients', 200, { cookie: owner.cookie });
	const scopedClient = clients.apps.find(app => app.id === example.appId);
	assert.ok(scopedClient);
	assert.ok(scopedClient.entry.startsWith(`/assets/workspace-app-clients/${active.id}/`));
	await asset(origin, scopedClient.entry, 200, owner.cookie);
	await asset(origin, scopedClient.entry, 401);
	await asset(origin, scopedClient.entry, 404, other.cookie);
	await asset(origin, scopedClient.entry.replace(active.id, sibling.id), 404, owner.cookie);
	const { data: siblingView } = await request(origin, `${workspacePath}/${sibling.id}/app-navigation`, 200, { cookie: owner.cookie });
	assert.deepEqual(siblingView, before.data);
	const { data: global } = await request(origin, '/api/app-clients', 200, { cookie: owner.cookie });
	assert.deepEqual(global.apps.map(client => client.id), [fixture.appId]);
	if (browser) await saveMemoInBrowser(browser, origin, owner.cookie, active, sibling, example);
	else await request(origin, base + '/memo', 200, { method: 'PUT', cookie: owner.cookie, body: { text: example.memo } });
	const { data: saved } = await request(origin, base + '/memo', 200, { cookie: owner.cookie });
	assert.equal(saved.text, example.memo);
	await request(origin, base + '/plugin', 200, { method: 'PUT', cookie: owner.cookie, body: { active: false } });
	await asset(origin, scopedClient.entry, 404, owner.cookie);
	await request(origin, base + '/memo', 404, { cookie: owner.cookie });
	const { data: after } = await request(origin, base + '/app-clients', 200, { cookie: owner.cookie });
	assert.deepEqual(after.apps.map(client => client.id), [fixture.appId]);
}

/** Selects an owned workspace in the real panel and saves through its scoped feature. */
async function saveMemoInBrowser(browser, origin, cookie, active, sibling, example) {
	const separator = cookie.indexOf('=');
	await browser.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin, httpOnly: true }]);
	const [page] = browser.pages();
	try {
		await page.goto(origin + '/notes/features.html');
		const workspace = page.getByRole('combobox', { name: 'Workspace' });
		await workspace.selectOption(active.id);
		const memoLink = page.getByRole('link', { name: 'Memo', exact: true });
		await memoLink.click();
		await page.getByRole('textbox', { name: 'Memo' }).fill(example.memo);
		await page.getByRole('button', { name: 'Save memo' }).click();
		await page.getByText('Memo saved.', { exact: true }).waitFor();
		await workspace.selectOption(sibling.id);
		await memoLink.waitFor({ state: 'detached' });
		await page.getByRole('textbox', { name: 'Memo' }).waitFor({ state: 'detached' });
	} finally {
		await page.goto('about:blank');
	}
}
