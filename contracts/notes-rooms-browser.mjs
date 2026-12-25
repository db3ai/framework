import assert from 'node:assert/strict';
import { rooms } from './verify-notes-rooms.mjs';

/** Runs the packaged whiteboard, chat, replay and studio join through a test-owned browser. */
export async function verifyNotesRoomsBrowser(page, origin, cookie, accountName) {
	const [name, ...value] = cookie.split('=');
	const context = page.context();
	await context.clearCookies();
	await context.addCookies([{ url: origin, name, value: value.join('='), httpOnly: true }]);
	const errors = [];
	/** Records page exceptions and browser policy failures from this dedicated page. */
	function report(error) { if (errors.length < 10) errors.push(error.message); }
	page.on('pageerror', report);
	try {
		const [response, clientModule] = await Promise.all([
			page.goto(origin + rooms.browserPath),
			page.waitForResponse(result => result.url() === origin + '/notes/websocket-client.mjs'),
		]);
		assert.equal(response.status(), 200);
		assert.equal(clientModule.status(), 200);
		await page.getByRole('heading', { name: 'Shared whiteboard' }).waitFor();
		const chat = page.getByLabel('Chat messages');
		await chat.getByText(rooms.chat.text.trim(), { exact: false }).waitFor();
		await page.getByText('1/500 saved strokes', { exact: true }).waitFor();
		await page.getByLabel('Guest name').fill('Browser Painter');
		await page.getByLabel('Chat message', { exact: true }).fill('Shared from the Notes browser');
		await page.getByRole('button', { name: 'Send message' }).click();
		await chat.getByText('Shared from the Notes browser', { exact: false }).waitFor();

		const board = await page.getByRole('img', { name: 'Shared drawing canvas' }).boundingBox();
		assert.ok(board && board.width > 100 && board.height > 100);
		await page.mouse.move(board.x + 30, board.y + 30);
		await page.mouse.down();
		await page.mouse.move(board.x + 90, board.y + 90, { steps: 3 });
		await page.mouse.up();
		await page.getByText('2/500 saved strokes', { exact: true }).waitFor();
		await page.reload();
		await page.getByText('2/500 saved strokes', { exact: true }).waitFor();
		await chat.getByText('Shared from the Notes browser', { exact: false }).waitFor();

		const selector = page.getByLabel('Room', { exact: true });
		await selector.selectOption('members');
		await page.getByText(accountName + ' (you)', { exact: true }).waitFor();
		await selector.selectOption('studio');
		const join = page.getByRole('button', { name: 'Join studio', exact: true });
		await join.waitFor();
		await page.getByLabel('Room code').fill('incorrect');
		await join.click();
		await page.getByText('Incorrect room code.', { exact: true }).waitFor();
		await page.getByLabel('Room code').fill(rooms.grantCode);
		await join.click();
		await chat.getByText(rooms.studioChat.text, { exact: false }).waitFor();
		assert.equal(await chat.getByText('Shared from the Notes browser', { exact: false }).count(), 0);
	} catch (error) {
		if (errors.length) throw new Error(errors.join('\n'), { cause: error });
		throw error;
	} finally {
		page.off('pageerror', report);
		try { await page.goto('about:blank'); } finally { await context.clearCookies(); }
	}
}
