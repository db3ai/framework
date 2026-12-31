import assert from 'node:assert/strict';
import { applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goCheckout, rustCheckout, ...rest] = process.argv.slice(2);
assert.ok(goCheckout && rustCheckout && !rest.length, 'Usage: node contracts/test-notes-billing-standing.mjs GO_CHECKOUT RUST_CHECKOUT');

const owner = 'notes-billing-policy';
const other = 'notes-other-policy';
const february = { start: '2027-02-01T00:00:00Z', end: '2027-03-01T00:00:00Z' };
const march = { start: february.end, end: '2027-04-01T00:00:00Z' };
const april = { start: march.end, end: '2027-05-01T00:00:00Z' };
const firstFailure = '2027-03-01T10:00:00Z';
const graceEnd = '2027-03-04T10:00:00Z';
const secondFailure = '2027-04-01T10:00:00Z';
const recovery = '2027-04-02T10:00:00Z';
const first = 'in_notes_overdue_1';
const second = 'in_notes_overdue_2';
const separate = 'in_notes_separate';
const card = { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2050 };

/** Confirms effective standing, card eligibility and the exact expiry shown to the owner. */
async function standing(command, billedOwner, at, status, allowed, expiry = null) {
	const result = await command({ action: 'account', owner: billedOwner, at });
	assert.equal(result.standing.ownerId, billedOwner);
	assert.equal(result.standing.status, status, at);
	assert.equal(result.hasBilling, allowed, at);
	const actualExpiry = result.standing.graceEndsAt;
	assert.equal(actualExpiry ? new Date(actualExpiry).toISOString() : null, expiry ? new Date(expiry).toISOString() : null);
	return result.standing;
}

/** Proves the spend checks Cloud uses for a first resource, an upgrade and a downgrade. */
async function exerciseProjection(command, invoke) {
	const unconfigured = await standing(command, owner, february.start, 'none', false);
	assert.equal(unconfigured.card, null);
	assert.equal(unconfigured.spendLimit, 0);
	assert.deepEqual(await command({ action: 'spend', owner, at: february.start, monthly: 4 }),
		{ allowed: false, reason: 'no_card', monthToDate: 0, projected: 14, spendLimit: 0 });
	const setup = { action: 'configure', at: february.start, savedCard: true };
	await command({ ...setup, owner });
	await command({ ...setup, owner: other });
	assert.deepEqual((await standing(command, owner, february.start, 'active', true)).card, card);
	assert.deepEqual(await command({ action: 'spend', owner, at: february.start, monthly: 4 }),
		{ allowed: false, reason: 'spend_limit', monthToDate: 0, projected: 14, spendLimit: 0 });
	await command({ action: 'limit', owner, at: february.start, limit: 39 });
	await invoke('notes:usage:start', owner, 'resize-policy', 'worker.small', '2027-02-27T22:00:00Z');
	const at = '2027-02-28T00:00:00Z';
	assert.equal((await standing(command, owner, at, 'active', true)).monthToDate, 12);
	assert.deepEqual(await command({ action: 'spend', owner, at, monthly: 3 }),
		{ allowed: true, monthToDate: 12, projected: 39, spendLimit: 39 });
	assert.deepEqual(await command({ action: 'spend', owner, at, monthly: 4 }),
		{ allowed: false, reason: 'spend_limit', monthToDate: 12, projected: 40, spendLimit: 39 });
	assert.deepEqual(await command({ action: 'spend', owner, at, monthly: -4 }),
		{ allowed: true, monthToDate: 12, projected: 32, spendLimit: 39 });
	await invoke('notes:usage:stop', owner, 'resize-policy', '2027-02-28T02:00:00Z');
}

/** Verifies expiry, retries, multiple unpaid invoices and reinstatement after the final one is paid. */
async function exerciseStanding(command, invoke) {
	const decline = await command({ action: 'close', ...february, at: firstFailure, payment: { status: 'failed', providerId: first } });
	assert.equal(decline.failed, 1);
	assert.equal(decline.calls[0].lines.reduce((total, line) => total + line.amount, 0), 14);
	await standing(command, owner, '2027-03-04T09:59:59Z', 'past_due', true, graceEnd);
	assert.deepEqual(await command({ action: 'spend', owner, at: '2027-03-04T09:59:59Z', monthly: 5 }),
		{ allowed: true, monthToDate: 0, projected: 15, spendLimit: 39 });
	await command({ action: 'configure', owner, at: '2027-03-02T00:00:00Z', complimentary: true });
	assert.deepEqual(await command({ action: 'spend', owner, at: '2027-03-02T00:00:00Z', monthly: 100 }),
		{ allowed: true, monthToDate: 0, projected: 110, spendLimit: null });
	await standing(command, owner, graceEnd, 'suspended', false, graceEnd);
	assert.equal((await command({ action: 'spend', owner, at: graceEnd, monthly: 5 })).reason, 'suspended');
	await standing(command, other, graceEnd, 'active', true);
	await command({ action: 'configure', owner, at: graceEnd, complimentary: false });
	await invoke('notes:usage:record', owner, 'standing-second-export', 'export.use', '1', '2027-03-06T00:00:00Z');
	const secondClose = await command({ action: 'close', ...march, at: secondFailure, payment: { status: 'failed', providerId: second } });
	assert.equal(secondClose.failed, 1);
	await command({ action: 'event', owner, at: secondFailure, payment: { status: 'failed', providerId: first } });
	await command({ action: 'event', owner, at: recovery, payment: { status: 'paid', providerId: first } });
	await standing(command, owner, recovery, 'suspended', false, graceEnd);
	await command({ action: 'limit', owner, at: recovery, limit: null });
	assert.equal((await standing(command, owner, recovery, 'suspended', false, graceEnd)).spendLimit, null);
	await command({ action: 'event', owner, at: recovery, payment: { status: 'paid', providerId: second } });
	const recovered = await standing(command, owner, recovery, 'active', true);
	assert.equal(recovered.spendLimit, null);
	assert.equal((await command({ action: 'spend', owner, at: recovery, monthly: 100 })).allowed, true);
	await command({ action: 'configure', owner, at: recovery, savedCard: false });
	assert.equal((await standing(command, owner, recovery, 'active', false)).card, null);
	assert.equal((await command({ action: 'spend', owner, at: recovery, monthly: 5 })).reason, 'no_card');
	await command({ action: 'configure', owner, at: recovery, savedCard: true });
}

/** Proves adjustments affect only the matching account and preserve its history after event replay. */
async function exerciseAdjustments(command, invoke) {
	const update = { action: 'adjust', at: recovery, providerId: first, adjustment: 'refunded' };
	await command({ ...update, owner: other });
	assert.equal((await command({ action: 'history', owner })).find(invoice => invoice.amount === 14).state, 'paid');
	await command({ ...update, owner });
	await command({ action: 'event', owner, at: recovery, payment: { status: 'paid', providerId: first } });
	assert.equal((await command({ action: 'history', owner })).find(invoice => invoice.amount === 14).state, 'refunded');
	const refunded = await standing(command, owner, recovery, 'active', true);
	assert.equal(refunded.spendLimit, null);
	await command({ action: 'adjust', owner, at: recovery, providerId: second, adjustment: 'disputed' });
	const suspended = await standing(command, owner, recovery, 'suspended', false);
	assert.equal(suspended.spendLimit, null);
	await command({ action: 'configure', owner, at: recovery, savedCard: true, complimentary: true });
	assert.equal((await command({ action: 'spend', owner, at: recovery, monthly: 5 })).reason, 'suspended');
	assert.equal((await command({ action: 'history', owner })).find(invoice => invoice.amount === 13).state, 'disputed');
	await standing(command, other, recovery, 'active', true);
	await invoke('notes:usage:record', other, 'standing-other-export', 'export.use', '1', '2027-04-07T00:00:00Z');
	await command({ action: 'close', ...april, at: april.end, payment: { status: 'paid', providerId: separate } });
	await command({ action: 'adjust', owner: other, at: april.end, providerId: separate, adjustment: 'fraud_warning' });
	await standing(command, other, april.end, 'suspended', false);
	assert.equal((await command({ action: 'history', owner: other }))[0].state, 'disputed');
}

/** Uses isolated persistent storage and scripted payment outcomes in each real Notes process. */
async function exercise({ admin, schema, edition, invoke, root }) {
	/** Executes a JSON billing operation in a separate Notes process. */
	const command = input => applyInvoiceCommand(invoke, root, input);
	await exerciseProjection(command, invoke);
	await exerciseStanding(command, invoke);
	await exerciseAdjustments(command, invoke);
	if (edition.name !== 'TypeScript') {
		// Reproduce the native row left by the previous release, which saved paid invoices before the standing column existed.
		await admin.query('UPDATE ??.db3_billing_invoice_accounts SET first_paid_ms=NULL WHERE owner_id=?', [schema, owner]);
		assert.equal((await standing(command, owner, recovery, 'suspended', false)).spendLimit, null);
	}
	console.log(edition.name + ' Notes passed signed spend projections, grace expiry, reinstatement and verified invoice adjustments');
}

await withNotesBilling(goCheckout, rustCheckout, context => verifyCompatibilityCase(
	'workflows.billing-standing.v1', context.edition.name, () => exercise(context),
));
