import assert from 'node:assert/strict';
import { bounded } from './notes-process-fixture.mjs';

/** Uses the saved note's ordinary link in whichever launcher is serving the browser. */
async function openNote(page, origin, title) {
	const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
	assert.equal(response?.status(), 200, 'Notes home page');
	const card = page.locator('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
	await card.getByRole('link', { name: 'Ask about this note', exact: true }).click();
	await page.getByRole('heading', { name: 'Ask about this note', exact: true }).waitFor();
	await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
}

/** Authenticates a dedicated fixture profile with its own registered Notes session. */
export async function openNotesAssistant(page, origin, cookie, title, conversation) {
	const separator = cookie.indexOf('=');
	assert.ok(separator > 0);
	await page.context().clearCookies();
	await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin,
		secure: origin.startsWith('https:') }]);
	await openNote(page, origin, title);
	await page.waitForURL(url => url.searchParams.get('conversation') === conversation);
	await page.getByText('Live', { exact: true }).waitFor();
}

/** Admits a message using the actual form and returns its normal persisted receipt. */
export async function sendNotesQuestion(page, collection, question) {
	const receipt = page.waitForResponse(response => new URL(response.url()).pathname === collection + '/queue' &&
		response.request().method() === 'POST');
	await page.getByRole('textbox', { name: 'Message', exact: true }).fill(question);
	await page.getByRole('button', { name: 'Send', exact: true }).click();
	const response = await receipt;
	assert.equal(response.status(), 202, await response.text());
	return response.json();
}

/** Simulates a lost acknowledgement after the real server admits a queued question. */
async function retryNotesQuestion(page, origin, collection, question) {
	const accepted = Promise.withResolvers();
	const endpoint = new URL(collection + '/queue', origin).href;
	await page.route(endpoint, async route => {
		try {
			const response = await route.fetch();
			try { accepted.resolve({ status: response.status(), receipt: await response.json() }); }
			finally { await response.dispose(); }
		} catch (cause) {
			accepted.resolve({ cause });
		} finally {
			await route.abort('failed');
		}
	}, { times: 1 });
	await page.getByRole('textbox', { name: 'Message', exact: true }).fill(question);
	await page.getByRole('button', { name: 'Send', exact: true }).click();
	const original = await bounded(accepted.promise, 10_000, 'Original browser submission');
	if (original.cause) throw original.cause;
	assert.equal(original.status, 202);
	const replay = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'POST');
	await page.getByRole('button', { name: 'Retry send', exact: true }).click();
	const response = await replay;
	assert.equal(response.status(), 202, await response.text());
	assert.deepEqual(await response.json(), original.receipt);
	return original.receipt;
}

/** Observes the real DOM for a partial or committed assistant message. */
export async function waitForNotesAnswer(page, text, streaming) {
	await page.locator(`#timeline li[data-role="assistant"][data-streaming="${streaming}"]`).getByText(text.trim(), { exact: true }).waitFor();
}

/** Waits for the browser client's own HTTP reconciliation after the next socket attaches. */
export function waitForBrowserSnapshot(page, path) {
	return page.waitForResponse(response => new URL(response.url()).pathname === path + '/snapshot' &&
		response.request().method() === 'GET' && response.ok());
}

/** Verifies durable selection through normal navigation, a second thread, and an explicit stop. */
export async function verifyNotesAssistantNavigation(page, { origin, collection, title, conversation, reply }) {
	await page.reload({ waitUntil: 'domcontentloaded' });
	await waitForNotesAnswer(page, reply, false);
	await openNote(page, origin, title);
	await page.waitForURL(url => url.searchParams.get('conversation') === conversation);
	await waitForNotesAnswer(page, reply, false);
	const saved = page.getByRole('combobox', { name: 'Saved conversations' });
	assert.equal(await saved.inputValue(), conversation);
	await page.getByRole('button', { name: 'New conversation', exact: true }).click();
	assert.equal(new URL(page.url()).searchParams.has('conversation'), false);
	const fresh = await retryNotesQuestion(page, origin, collection, 'Keep this question in a separate conversation.');
	assert.notEqual(fresh.conversationId, conversation);
	await page.waitForURL(url => url.searchParams.get('conversation') === fresh.conversationId);
	const listed = await page.request.get(origin + collection);
	assert.equal(listed.status(), 200);
	assert.deepEqual((await listed.json()).conversations.map(item => item.id).sort(), [conversation, fresh.conversationId].sort());
	const stopped = page.waitForResponse(response => new URL(response.url()).pathname === `${collection}/${fresh.conversationId}/stop` &&
		response.request().method() === 'POST');
	await page.getByRole('button', { name: 'Stop', exact: true }).click();
	assert.equal((await stopped).status(), 204);
	await page.getByText('Stopped', { exact: true }).waitFor();
	await saved.selectOption(conversation);
	await waitForNotesAnswer(page, reply, false);
	assert.equal(await page.locator('#timeline').getByText('Keep this question in a separate conversation.', { exact: true }).count(), 0);
}
