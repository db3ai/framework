import assert from 'node:assert/strict';
import { applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...rest] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !rest.length, 'Usage: node contracts/test-notes-invoices.mjs GO_CHECKOUT RUST_CHECKOUT');

const october = { start: '2026-10-01T00:00:00Z', end: '2026-11-01T00:00:00Z' };
const november = { start: october.end, end: '2026-12-01T00:00:00Z' };
const december = { start: november.end, end: '2027-01-01T00:00:00Z' };
const setup = '2026-10-01T00:00:00Z';
const firstClose = '2026-11-01T10:00:00Z';
const paidAt = '2026-11-02T10:00:00Z';
const pending = { providerId: 'in_notes_pending', status: 'pending', payUrl: 'https://notes.example.test/pay' };
const payer = 'notes-payer';
const neighbour = 'notes-other';

const firstLines = [
	{ price: 'export.use', label: 'Notes export', quantity: 2, unit: 'use', amount: 6 },
	{ price: 'worker.small', label: 'Notes worker, small', resourceId: 'worker', quantity: 2, unit: 'hour', amount: 2 },
	{ price: 'platform-fee', label: 'Notes workspace fee', quantity: 1, unit: 'month', amount: 10 },
];

/** Proves a lost response preserves one frozen period and the provider can settle it after restart. */
async function exerciseRecovery(command, invoke) {
	assert.deepEqual(await command({ action: 'history', owner: payer }), []);
	assert.deepEqual(await command({ action: 'close', at: firstClose, ...october }), { invoiced: 0, failed: 0, calls: [] });
	for (const owner of [payer, neighbour]) {
		assert.deepEqual(await command({ action: 'configure', owner, at: setup, savedCard: true }), { ok: true });
	}
	await invoke('notes:usage:start', payer, 'worker', 'worker.small', '2026-10-06T06:00:00Z');
	await invoke('notes:usage:stop', payer, 'worker', '2026-10-06T08:00:00Z');
	await invoke('notes:usage:record', payer, 'export-first', 'export.use', '2', '2026-10-06T07:00:00Z');
	let firstKey;
	await assert.rejects(command({ action: 'close', at: firstClose, ...october, dropResponse: true }), error => {
		firstKey = /simulated lost invoice response for (invoice:[A-Z0-9]{26}:2026-10)/i.exec(error.stderr)?.[1];
		return firstKey !== undefined;
	});

	const [saved] = await command({ action: 'history', owner: payer });
	assert.equal(saved.state, 'pending');
	assert.equal(saved.amount, 18);
	assert.equal(saved.payUrl, null);
	assert.equal(saved.paidAt, null);
	assert.equal(new Date(saved.periodStart).toISOString(), new Date(october.start).toISOString());
	assert.deepEqual(saved.lines, firstLines);

	await invoke('notes:usage:record', payer, 'export-late', 'export.use', '4', '2026-10-18T00:00:00Z');
	const recalculated = await invoke('notes:usage:preview', payer, '2026-10-31T23:00:00Z');
	assert.equal(recalculated.amount, 30);
	await command({ action: 'configure', owner: payer, at: firstClose, complimentary: true });
	const retry = await command({ action: 'close', at: firstClose, ...october, payment: pending });
	assert.equal(retry.invoiced, 1);
	assert.equal(retry.failed, 0);
	assert.equal(retry.calls.length, 1);
	assert.deepEqual(retry.calls[0].lines, firstLines);
	assert.equal(retry.calls[0].customerId, 'notes:' + payer);
	assert.equal(retry.calls[0].idempotencyKey, firstKey);
	assert.equal(retry.calls[0].description, 'Usage for 2026-10');
	assert.equal(retry.calls[0].currency, 'usd');
	assert.match(retry.calls[0].risk.accountId, /^[0-9A-Z]{26}$/i);
	assert.ok(Number.isFinite(Date.parse(retry.calls[0].risk.accountCreatedAt)));
	assert.deepEqual(await command({ action: 'history', owner: neighbour }), []);

	const onFile = await command({ action: 'close', at: firstClose, ...october, payment: pending });
	assert.deepEqual(onFile, retry);
	const [awaitingPayment] = await command({ action: 'history', owner: payer });
	assert.equal(awaitingPayment.id, saved.id);
	assert.equal(awaitingPayment.payUrl, pending.payUrl);
	assert.equal(awaitingPayment.complimentary, false);

	await command({ action: 'event', owner: neighbour, at: firstClose, payment: { ...pending, status: 'paid' } });
	assert.equal((await command({ action: 'history', owner: payer }))[0].state, 'pending');
	await command({ action: 'event', owner: payer, at: firstClose, payment: { ...pending, status: 'failed' } });
	assert.equal((await command({ action: 'history', owner: payer }))[0].state, 'failed');
	await command({ action: 'event', owner: payer, at: paidAt, payment: { ...pending, status: 'paid' } });
	await command({ action: 'event', owner: payer, at: '2026-11-03T10:00:00Z', payment: { ...pending, status: 'paid' } });
	await command({ action: 'event', owner: payer, at: '2026-11-04T10:00:00Z', payment: { ...pending, status: 'failed' } });
	const paid = await command({ action: 'history', owner: payer });
	assert.equal(paid.length, 1);
	assert.equal(paid[0].id, saved.id);
	assert.equal(paid[0].state, 'paid');
	assert.equal(paid[0].payUrl, null);
	assert.equal(paid[0].amount, 18);
	assert.equal(new Date(paid[0].paidAt).toISOString(), new Date(paidAt).toISOString());
	assert.deepEqual(paid[0].lines, firstLines);
	assert.deepEqual(await command({ action: 'close', at: paidAt, ...october }), { invoiced: 0, failed: 0, calls: [] });
}

/** Checks direct declines, complimentary invoices and periods with no chargeable usage. */
async function exerciseBatch(command, invoke) {
	for (const [owner, price] of [[payer, 'export.use'], [neighbour, 'export.use'], ['without-card', 'export.use'], ['free-usage', 'export.free']]) {
		await invoke('notes:usage:record', owner, 'november-' + owner, price, '1', '2026-11-06T07:00:00Z');
	}
	const payment = { status: 'failed', providerId: 'in_notes_declined' };
	const result = await command({ action: 'close', ...november, at: november.end, payment });
	assert.equal(result.invoiced, 1);
	assert.equal(result.failed, 2);
	assert.equal(result.calls.length, 1);
	assert.equal(result.calls[0].customerId, 'notes:' + neighbour);
	const complimentary = (await command({ action: 'history', owner: payer }))[0];
	assert.equal(complimentary.state, 'paid');
	assert.equal(complimentary.complimentary, true);
	assert.equal(complimentary.amount, 13);
	for (const owner of [neighbour, 'without-card']) {
		const [declined] = await command({ action: 'history', owner });
		assert.equal(declined.state, 'failed');
		assert.equal(declined.amount, 13);
		assert.equal(declined.paidAt, null);
	}
	assert.deepEqual(await command({ action: 'history', owner: 'free-usage' }), []);
	assert.deepEqual(await command({ action: 'close', ...november, at: november.end }), { invoiced: 0, failed: 0, calls: [] });
}

/** Races first issue from two process roles using the same provider idempotency key. */
async function exerciseConcurrentClose(command, invoke) {
	await invoke('notes:usage:record', neighbour, 'december-first', 'export.use', '2', '2026-12-06T07:00:00Z');
	const input = { action: 'close', ...december, at: december.end, payment: { ...pending, providerId: 'in_notes_concurrent' } };
	const closes = await Promise.all([command(input), command(input)]);
	assert.deepEqual(closes[0], closes[1]);
	assert.equal(closes[0].invoiced, 1);
	assert.equal(closes[0].calls.length, 1);
	const invoices = await command({ action: 'history', owner: neighbour });
	assert.equal(invoices.length, 2);
	const decemberInvoices = invoices.filter(invoice => new Date(invoice.periodStart).toISOString() === new Date(december.start).toISOString());
	assert.equal(decemberInvoices.length, 1);
	assert.equal(decemberInvoices[0].state, 'pending');
	assert.equal(decemberInvoices[0].amount, 16);
}

/** Exercises the Notes metering and collection path with an isolated database for this edition. */
async function exercise({ edition, invoke, root }) {
	/** Reads one invoice result from a new console process. */
	const command = input => applyInvoiceCommand(invoke, root, input);
	await exerciseRecovery(command, invoke);
	await exerciseBatch(command, invoke);
	await exerciseConcurrentClose(command, invoke);
	console.log(edition.name + ' Notes passed invoice issuance, retry, collection and owner-scoped history');
}

await withNotesBilling(goCheckout, rustCheckout, context => verifyCompatibilityCase(
	'workflows.metered-invoices.v1', context.edition.name, () => exercise(context),
));
