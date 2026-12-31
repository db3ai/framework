import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';

/** Runs Notes' visible account flow in an owned Chromium profile with a virtual passkey. */
export async function verifyNotesPasskeyBrowser(origin, scratch, edition) {
	const directory = join(scratch, 'codex-notes-passkey-browser');
	const context = await chromium.launchPersistentContext(directory, {
		headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, viewport: { width: 1180, height: 770 },
	});
	try {
		const page = context.pages()[0] ?? await context.newPage();
		page.setDefaultTimeout(15_000);
		const session = await context.newCDPSession(page);
		await session.send('WebAuthn.enable');
		await session.send('WebAuthn.addVirtualAuthenticator', { options: {
			protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
			isUserVerified: true, automaticPresenceSimulation: true,
		} });
		await page.goto(origin);
		const typescript = edition === 'TypeScript';
		if (typescript) await page.getByRole('button', { name: 'Create your account', exact: true }).click();
		else if (edition === 'Rust') await page.getByRole('button', { name: 'Create account', exact: true }).click();
		else await page.getByRole('link', { name: 'Create an account', exact: true }).click();
		await page.getByLabel('Name', { exact: true }).fill('Browser passkey owner');
		await page.getByLabel('Email', { exact: true }).fill('browser-passkey@example.test');
		await page.getByLabel('Password', { exact: true }).fill('Notes browser fixture 1!');
		await page.getByRole('button', { name: typescript ? 'Create account' : 'Create an account', exact: true }).click();
		await page.getByRole('link', { name: 'Passkeys', exact: true }).click();
		await page.getByRole('button', { name: 'Add passkey', exact: true }).click();
		await page.getByLabel('Passkey name').fill('Browser virtual passkey');
		await page.getByRole('button', { name: 'Save name', exact: true }).click();
		await page.getByRole('heading', { name: 'Browser virtual passkey', exact: true }).waitFor();
		if (!typescript) await page.getByRole('link', { name: 'Back to Notes', exact: true }).click();
		await page.getByRole('button', { name: 'Sign out', exact: true }).click();
		if (typescript) await page.getByRole('navigation').getByRole('button', { name: 'Sign in', exact: true }).click();
		await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();
		await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor();
		await page.getByRole('link', { name: 'Passkeys', exact: true }).click();
		page.once('dialog', async dialog => { await dialog.accept(); });
		await page.getByRole('button', { name: 'Remove Browser virtual passkey', exact: true }).click();
		await page.getByText('This account has no passkeys.', { exact: true }).waitFor();
		await session.detach();
	} finally {
		await context.close();
		await assert.rejects(lstat(join(directory, 'SingletonLock')), { code: 'ENOENT' });
	}
	console.log('Owned Chromium verified passkey enrollment, rename, sign-in and removal and closed its profile.');
}
