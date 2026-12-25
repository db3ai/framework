import assert from 'node:assert/strict';
import { enrollAuthenticator, request } from './notes-process-fixture.mjs';

const path = '/api/account/merge';
const sourcePath = path + '/source';
const sourceEmail = 'settings-source@workspace.example.test';
const destinationEmail = 'settings-destination@example.test';
const passphrase = 'Synthetic browser account passphrase';
const googleScript = 'https://accounts.google.com/gsi/client';
const title = 'A note saved in the source account';

/** Starts the fake Google chooser while real Notes servers independently verify its signed response. */
export async function simulateMergeGoogleButton(page, credential) {
	await page.exposeFunction('db3MergeFixtureCredential', nonce => sourceCredential(credential, { nonce }));
	await page.route(googleScript, route => route.fulfill({
		contentType: 'text/javascript',
		body: `let active;
			window.google = { accounts: { id: {
				initialize(input) { active = input; },
				renderButton(target) {
					const button = document.createElement('button');
					button.type = 'button';
					button.textContent = 'Sign in with Google';
					button.onclick = async () => active.callback(await window.db3MergeFixtureCredential(active.nonce));
					target.append(button);
				}
			} } };`,
	}));
}

/** Exercises the browser's sealed receipts through real credentials and account ownership. */
export async function verifyNotesBrowserMerge(origin, credential, replaceHost, page) {
	const source = await register(origin, 'Source Notebook', sourceEmail);
	const destination = await register(origin, 'Keep this Notebook', destinationEmail);
	const { cookie: secondLogin } = await request(origin, '/api/login', 200, { method: 'POST', body: { email: destinationEmail, password: passphrase } });
	const identity = (await request(origin, '/api/me', 200, { cookie: destination })).data.user;
	const sourceIdentity = (await request(origin, '/api/me', 200, { cookie: source })).data.user;
	const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie: source, body: { title, body: 'Saved before confirming both accounts.' } });
	const notePath = '/api/notes/' + note.id;
	await request(origin, path, 401);
	const settings = await request(origin, path, 200, { cookie: destination });
	assert.deepEqual(settings.data.destination, identity);
	assert.equal(settings.headers.get('cache-control'), 'no-store');
	assert.equal(typeof settings.data.googleNonce, 'string');
	await request(origin, sourcePath, 403, {
		method: 'POST', cookie: destination, requestOrigin: 'https://other.example.test', body: { email: sourceEmail, password: passphrase },
	});
	await request(origin, sourcePath, 401, { method: 'POST', cookie: destination, body: { email: sourceEmail, password: 'A different synthetic passphrase' } });
	const verified = await request(origin, sourcePath, 200, { method: 'POST', cookie: destination, body: { email: sourceEmail, password: passphrase } });
	assert.deepEqual(verified.data, { source: sourceIdentity });
	assertTemporaryCookie(verified.headers);
	const combined = destination + '; ' + verified.cookie;
	await request(origin, path, 400, { method: 'POST', cookie: combined, body: { confirm: true, sourceId: null } });
	await request(origin, path, 401, { method: 'POST', cookie: secondLogin + '; ' + verified.cookie, body: { confirm: true, sourceId: sourceIdentity.id } });
	await request(origin, path, 409, { method: 'POST', cookie: combined, body: { confirm: true, sourceId: identity.id } });
	const cancelled = await request(origin, path, 204, { method: 'DELETE', cookie: combined });
	assert.match(cancelled.headers.get('set-cookie') ?? '', /^db3_notes_merge=;/);
	await request(origin, path, 401, { method: 'POST', cookie: combined, body: { confirm: true, sourceId: sourceIdentity.id } });
	await request(origin, notePath, 200, { cookie: source });

	await request(origin, '/api/auth/providers/google', 200, { method: 'POST', cookie: source, body: sourceCredential(credential) });
	const code = await enrollAuthenticator(origin, source);
	const nonce = settings.data.googleNonce;
	await request(origin, sourcePath, 401, { method: 'POST', cookie: destination, body: { ...sourceCredential(credential), nonce } });
	await request(origin, sourcePath, 401, { method: 'POST', cookie: secondLogin, body: { ...sourceCredential(credential, { nonce }), nonce } });
	const newEmail = 'only-merge-existing@workspace.example.test';
	await request(origin, sourcePath, 401, {
		method: 'POST', cookie: destination, body: { ...sourceCredential(credential, { sub: 'unknown-merge-subject', email: newEmail, nonce }), nonce },
	});
	await register(origin, 'New Notebook', newEmail);
	const pending = await request(origin, sourcePath, 200, { method: 'POST', cookie: destination, body: { ...sourceCredential(credential, { nonce }), nonce } });
	assert.deepEqual(Object.keys(pending.data), ['twoFactor']);
	assert.equal(pending.cookie, undefined);
	await request(origin, sourcePath, 401, { method: 'POST', cookie: secondLogin, body: { challenge: pending.data.twoFactor, code } });
	await request(origin, '/api/login/two-factor', 401, { method: 'POST', body: { challenge: pending.data.twoFactor, code } });
	await request(origin, notePath, 404, { cookie: destination });
	if (page) {
		await confirmInBrowser(page, origin, destination, identity, sourceIdentity, code, replaceHost);
	} else {
		const ready = await request(origin, sourcePath, 200, { method: 'POST', cookie: destination, body: { challenge: pending.data.twoFactor, code } });
		assertTemporaryCookie(ready.headers);
		assert.deepEqual(ready.data, { source: sourceIdentity });
		await replaceHost();
		await request(origin, path, 200, { method: 'POST', cookie: destination + '; ' + ready.cookie, body: { confirm: true, sourceId: sourceIdentity.id } });
	}
	assert.equal((await request(origin, notePath, 200, { cookie: destination })).data.note.title, title);
	assert.deepEqual((await request(origin, '/api/me', 200, { cookie: destination })).data.user, identity);
	await request(origin, notePath, 401, { cookie: source });
}

/** Checks real controls, cookies and navigation while simulating only the Google service. */
async function confirmInBrowser(page, origin, destination, identity, source, code, replaceHost) {
	const [name, value] = destination.split('=', 2);
	await page.context().clearCookies();
	await page.context().addCookies([{ name, value, url: origin, httpOnly: true, sameSite: 'Lax' }]);
	await page.goto(origin + '/#notes', { waitUntil: 'domcontentloaded' });
	const [settings] = await Promise.all([
		page.waitForResponse(reply => reply.url() === origin + '/auth/merge.html'),
		page.getByRole('link', { name: 'Merge accounts', exact: true }).click(),
	]);
	assert.match(await settings.headerValue('content-security-policy'), /frame-ancestors 'none'/);
	await page.getByText(identity.email, { exact: false }).waitFor();
	const pending = await submit(page, origin + sourcePath, page.getByRole('button', { name: 'Sign in with Google' }));
	assert.equal(pending.status(), 200);
	assert.equal(await pending.headerValue('set-cookie'), null);
	await page.getByLabel('Authenticator or recovery code').fill(code);
	const ready = await submit(page, origin + sourcePath, page.getByRole('button', { name: 'Verify code' }));
	assert.equal(ready.status(), 200);
	const proof = (await page.context().cookies(origin + path)).find(cookie => cookie.name === 'db3_notes_merge');
	assert.ok(proof?.httpOnly && proof.path === path && proof.sameSite === 'Strict');
	assert.ok(!(await page.evaluate(() => document.cookie)).includes('db3_notes_merge'));
	assert.equal((await page.context().cookies(origin)).find(cookie => cookie.name === name)?.value, value);
	await page.getByText(source.email, { exact: false }).waitFor();
	await replaceHost();
	await page.getByRole('checkbox', { name: /close the source account/ }).check();
	const committed = await submit(page, origin + path, page.getByRole('button', { name: 'Merge accounts', exact: true }));
	assert.equal(committed.status(), 200);
	await page.getByRole('heading', { name: 'Accounts merged' }).waitFor();
	assert.ok(!(await page.context().cookies(origin + path)).some(cookie => cookie.name === 'db3_notes_merge'));
	await page.getByRole('link', { name: 'Back to Notes' }).click();
	await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

/** Captures the exchange before activating the corresponding browser control. */
async function submit(page, url, action) {
	const [response] = await Promise.all([
		page.waitForResponse(reply => reply.url() === url && reply.request().method() === 'POST'),
		action.click(),
	]);
	return response;
}

/** Requires a short scoped cookie while keeping the root session untouched. */
function assertTemporaryCookie(headers) {
	const cookie = headers.get('set-cookie') ?? '';
	assert.ok(cookie.startsWith('db3_notes_merge='));
	assert.match(cookie, /Path=\/api\/account\/merge/);
	assert.match(cookie, /HttpOnly/i);
	assert.match(cookie, /SameSite=Strict/i);
	assert.match(cookie, /Max-Age=300/);
}

/** Creates an ordinary Notes fixture account. */
async function register(origin, name, email) {
	return (await request(origin, '/api/register', 201, { method: 'POST', body: { name, email, password: passphrase } })).cookie;
}

/** Signs only the synthetic identity served by this test's local Google signer. */
function sourceCredential(credential, claims = {}) {
	return credential({ sub: 'settings-source-subject', email: sourceEmail, name: 'Source Notebook', ...claims });
}
