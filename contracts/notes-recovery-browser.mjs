import assert from 'node:assert/strict';

/** Opens the recovery request from the edition's ordinary sign-in form. */
export async function openRecovery(page, origin) {
	await page.context().clearCookies();
	await page.goto(origin + '/#login', { waitUntil: 'domcontentloaded' });
	await page.getByRole('link', { name: 'Forgot password?' }).click();
	await page.getByRole('heading', { name: 'Reset your password', exact: true }).waitFor();
}

/** Requests a code in the browser and checks its account-neutral response and status. */
export async function requestCode(page, origin, email) {
	await page.getByLabel('Email', { exact: true }).fill(email);
	const response = await submit(page, origin, '/api/password/forgot', page.getByRole('button', { name: 'Send reset code' }));
	assert.equal(response.status(), 202);
	await page.getByText('If an account matches that email, we’ll send a reset code.', { exact: true }).waitFor();
	return response.json();
}

/** Redeems the delivered code, requires matching passwords and checks that no session was issued. */
export async function redeemCode(page, origin, { link, token }, replacement) {
	await page.goto(link, { waitUntil: 'domcontentloaded' });
	await page.getByRole('heading', { name: 'Set a new password', exact: true }).waitFor();
	await page.getByLabel('Reset code', { exact: true }).fill(token);
	await page.getByLabel('New password', { exact: true }).fill(replacement);
	await page.getByLabel('Confirm password', { exact: true }).fill(replacement + '!');
	const change = page.getByRole('button', { name: 'Change password' });
	await change.click();
	await page.getByText('The passwords do not match.', { exact: true }).waitFor();
	await page.getByLabel('Confirm password', { exact: true }).fill(replacement);
	const response = await submit(page, origin, '/api/password/reset', change);
	assert.equal(response.status(), 200);
	await page.getByRole('heading', { name: 'Password changed', exact: true }).waitFor();
	assert.ok((await response.headersArray()).every(header => header.name.toLowerCase() !== 'set-cookie'));
	await page.getByRole('link', { name: 'Back to sign in' }).click();
}

/** Uses the new password and enrolled authenticator, then reads the owned note with the browser's session. */
export async function signInAgain(page, origin, { email, password, factor, title, cookieName }) {
	await page.getByLabel('Email', { exact: true }).fill(email);
	const passwordField = page.getByLabel('Password', { exact: true });
	await passwordField.fill(password);
	const signIn = page.locator('form').filter({ has: passwordField }).getByRole('button', { name: 'Sign in', exact: true });
	const passwordResponse = await submit(page, origin, '/api/login', signIn);
	assert.equal(passwordResponse.status(), 200);
	assert.equal(typeof (await passwordResponse.json()).twoFactor, 'string');
	assert.ok((await passwordResponse.headersArray()).every(header => header.name.toLowerCase() !== 'set-cookie'));
	await page.getByLabel('Authenticator or recovery code', { exact: true }).fill(factor);
	const verified = await submit(page, origin, '/api/login/two-factor', page.getByRole('button', { name: 'Verify your sign-in', exact: true }));
	assert.equal(verified.status(), 200);
	await page.getByRole('heading', { name: title, exact: true }).waitFor();
	assert.ok((await page.context().cookies(origin)).some(cookie => cookie.name === cookieName && cookie.httpOnly));
	const savedNotes = await page.request.get(origin + '/api/notes');
	assert.equal(savedNotes.status(), 200);
	assert.ok((await savedNotes.json()).notes.some(note => note.title === title));
}

/** Listens before submitting so requests can be observed even when the server answers immediately. */
async function submit(page, origin, path, button) {
	const [response] = await Promise.all([
		page.waitForResponse(reply => reply.url() === origin + path && reply.request().method() === 'POST'),
		button.click(),
	]);
	return response;
}
