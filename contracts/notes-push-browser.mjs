import assert from 'node:assert/strict';
import { fixture } from './web-push-fixture.mjs';

/** Simulates the external browser push service while the page registers its actual worker and uses its actual API. */
export async function enrollNotesBrowser(page, origin, cookie, subscription) {
	const separator = cookie.indexOf('=');
	assert.ok(separator > 0);
	await page.context().clearCookies();
	await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin }]);
	await page.addInitScript(({ origin, subscription, expected }) => {
		if (location.origin !== origin) return;
		const key = 'notes-push-fixture-device';
		const permissionKey = 'notes-push-fixture-permission';
		Object.defineProperty(Notification, 'permission', {
			configurable: true,
			/** Preserves the synthetic browser permission when the settings page reloads. */
			get() { return sessionStorage.getItem(permissionKey) ?? 'default'; },
		});
		/** Emulates the user's approval of the browser prompt in the headless fixture. */
		Notification.requestPermission = async function () {
			sessionStorage.setItem(permissionKey, 'granted');
			return 'granted';
		};
		/** Emulates the external provider's subscription capability after browser permission is granted. */
		function subscriptionHandle() {
			return {
				endpoint: subscription.endpoint,
				/** Returns the same browser JSON shape as the real Push API. */
				toJSON() { return subscription; },
				/** Clears the fixture device as the browser would after unsubscribe. */
				async unsubscribe() { sessionStorage.removeItem(key); return true; },
			};
		}
		/** Reports a previously enrolled fixture device after reload or navigation. */
		PushManager.prototype.getSubscription = async function () {
			return sessionStorage.getItem(key) ? subscriptionHandle() : null;
		};
		/** Checks the application key and returns only synthetic provider credentials. */
		PushManager.prototype.subscribe = async function ({ userVisibleOnly, applicationServerKey }) {
			const encoded = btoa(String.fromCharCode(...new Uint8Array(applicationServerKey)))
				.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
			if (Notification.permission !== 'granted' || !userVisibleOnly || expected !== encoded) {
				throw new Error('Invalid Web Push enrollment.');
			}
			sessionStorage.setItem(key, 'active');
			return subscriptionHandle();
		};
	}, { origin, subscription, expected: fixture.publicKey });

	await page.goto(origin, { waitUntil: 'domcontentloaded' });
	await page.getByRole('link', { name: 'Device notifications', exact: true }).click();
	await page.getByRole('heading', { name: 'Device notifications', exact: true }).waitFor();
	const [response] = await Promise.all([
		page.waitForResponse(response => new URL(response.url()).pathname === '/api/push/devices' &&
			response.request().method() === 'POST'),
		page.getByRole('button', { name: 'Enable on this browser', exact: true }).click(),
	]).catch(async error => {
		const status = await page.locator('#push-status').textContent({ timeout: 3_000 });
		throw new Error('Browser enrolment stalled. The page reported ' + JSON.stringify(status), { cause: error });
	});
	assert.equal(response.status(), 201, await response.text());
	await page.getByRole('status').filter({ hasText: /^This browser is enrolled\.$/ }).waitFor();
	assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.ready).active?.scriptURL),
		origin + '/push-worker.js');
	return (await response.json()).device;
}

/** Files the note's ordinary review receipt from the account page. */
export async function queueBrowserReview(page, id) {
	await page.getByRole('combobox', { name: 'Saved note', exact: true }).selectOption(id);
	const [response] = await Promise.all([
		page.waitForResponse(response => new URL(response.url()).pathname === '/api/notifications/demo' &&
			response.request().method() === 'POST'),
		page.getByRole('button', { name: 'Send a review notice', exact: true }).click(),
	]);
	assert.equal(response.status(), 202, await response.text());
	await page.getByRole('status').filter({ hasText: /^Review notice saved\. A worker will send it while it is unread\.$/ }).waitFor();
	return response.json();
}

/** Reads the persisted delivery state after host replacement and forgets the device through the page. */
export async function removeNotesBrowser(page, origin) {
	await page.goto(origin + '/notes/push.html', { waitUntil: 'domcontentloaded' });
	await page.getByText(/This browser · Delivery accepted/).waitFor();
	await page.getByRole('button', { name: 'Turn off on this browser', exact: true }).click();
	await page.getByRole('status').filter({ hasText: /^Notifications are off on this browser\.$/ }).waitFor();
	await page.getByText('No devices enrolled.', { exact: true }).waitFor();
}
