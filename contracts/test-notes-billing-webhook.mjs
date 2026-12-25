import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { runNotesStripeFixture } from './notes-stripe-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-billing-webhook.mjs GO_CHECKOUT RUST_CHECKOUT');

const owner = 'signed-invoice-owner';
const other = 'signed-invoice-other';
const cardOwner = 'signed-invoice-card';
const cardCustomer = 'notes:' + cardOwner;
const october = { start: '2026-10-01T00:00:00Z', end: '2026-11-01T00:00:00Z' };
const november = { start: october.end, end: '2026-12-01T00:00:00Z' };
const december = { start: november.end, end: '2027-01-01T00:00:00Z' };
const webhookPath = '/api/notes/billing/webhook';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Makes a synthetic Stripe snapshot with the exact bytes delivered by the HTTP fixture. */
function event(id, type, providerId, customer = 'notes:' + owner) {
	return snapshot(id, type, {
		id: providerId, customer, amount_paid: type === 'invoice.paid' ? 13 : 0,
		...(type === 'invoice.payment_failed' ? { last_finalization_error: { message: 'fixture declined payment' } } : {}),
	});
}

/** Serializes a Stripe event with intentional whitespace to test exact-body verification. */
function snapshot(id, type, object, previous) {
	return Buffer.from(JSON.stringify({ id, object: 'event', type, data: { object, previous_attributes: previous } }, null, '\t') + '\n');
}

/** Signs the fixture body and exercises the real callback without a browser origin or cookie. */
async function post(origin, secret, bytes, expected, options = {}) {
	const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
	const mac = createHmac('sha256', secret).update(timestamp + '.').update(bytes).digest('hex');
	const signature = options.header ?? ('t=' + timestamp + ',v1=' + '0'.repeat(64) + ',v1=' + mac + ',v0=ignored');
	const response = await fetch(origin + webhookPath, {
		method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
		body: options.body ?? bytes, signal: AbortSignal.timeout(15_000),
	});
	const payload = await response.json();
	assert.equal(response.status, expected, JSON.stringify(payload));
	if (expected === 200) assert.deepEqual(payload, { received: true });
	return payload;
}

/** Reads the installed event receipt and projects native or TypeScript storage into the shared fields. */
async function receipt(admin, schema, edition, eventId) {
	const sql = edition.name === 'TypeScript'
		? 'SELECT type AS kind,event AS payload,processed_at AS processed,error FROM ??.billing_events WHERE event_id=?'
		: 'SELECT event_type AS kind,event_payload AS payload,processed_ms AS processed,last_error AS error FROM ??.db3_billing_events WHERE event_id=?';
	const [rows] = await admin.query(sql, [schema, eventId]);
	assert.ok(rows.length <= 1, eventId);
	const row = rows[0];
	if (row && typeof row.payload === 'string') row.payload = JSON.parse(row.payload);
	return row;
}

/** Checks that one receipt survives an uncertain return before the collection process binds the provider ID. */
async function earlyDelivery(context, command, send, read, restart) {
	const { invoke } = context;
	await command({ action: 'configure', owner, at: october.start, savedCard: true });
	await invoke('notes:usage:record', owner, 'signed-october-use', 'export.use', '1', '2026-10-12T00:00:00Z');
	await assert.rejects(command({ action: 'close', ...october, at: october.end, dropResponse: true }), /simulated lost invoice response/);
	const paid = event('evt_early_paid', 'invoice.paid', 'in_notes_early');
	await send(paid, 503);
	const saved = await read('evt_early_paid');
	assert.equal(saved.kind, 'charge.paid');
	assert.equal(saved.processed, null);
	assert.equal(saved.error, 'invoice_unbound');
	await restart();

	const close = await command({ action: 'close', ...october, at: october.end, payment: { status: 'pending', providerId: 'in_notes_early' } });
	assert.equal(close.invoiced, 1);
	assert.deepEqual(await command({ action: 'replay-webhook', eventId: 'evt_early_paid', at: '2026-11-02T10:00:00Z' }), { ok: true });
	assert.equal((await command({ action: 'history', owner }))[0].state, 'paid');
	const applied = await read('evt_early_paid');
	assert.ok(applied.processed);
	assert.equal(applied.error, null);
	await send(paid, 200);
	assert.deepEqual(await read('evt_early_paid'), applied);
	await send(event('evt_late_decline', 'invoice.payment_failed', 'in_notes_early'), 200);
	assert.equal((await command({ action: 'history', owner }))[0].state, 'paid');
}

/** Exercises signature rejection, scoped payment outcomes and durable recovery after a database error. */
async function failedDelivery(context, command, send, read) {
	const { admin, schema, edition, invoke } = context;
	await command({ action: 'configure', owner: other, at: november.start, savedCard: true });
	await invoke('notes:usage:record', owner, 'signed-november-use', 'export.use', '1', '2026-11-12T00:00:00Z');
	await command({ action: 'close', ...november, at: november.end, payment: { status: 'pending', providerId: 'in_notes_retry' } });

	const changed = event('evt_body_changed', 'invoice.paid', 'in_notes_retry');
	await send(changed, 400, { body: Buffer.concat([changed, Buffer.from(' ')]) });
	await send(event('evt_stale', 'invoice.paid', 'in_notes_retry'), 400, { timestamp: Math.floor(Date.now() / 1000) - 600 });
	await send(event('evt_future', 'invoice.paid', 'in_notes_retry'), 400, { timestamp: Math.floor(Date.now() / 1000) + 600 });
	await send(event('evt_missing_signature', 'invoice.paid', 'in_notes_retry'), 400, { header: '' });
	for (const id of ['evt_body_changed', 'evt_stale', 'evt_future', 'evt_missing_signature']) assert.equal(await read(id), undefined);

	await send(event('evt_declined', 'invoice.payment_failed', 'in_notes_retry'), 200);
	await send(event('evt_other_customer', 'invoice.paid', 'in_notes_retry', { id: 'notes:' + other }), 200);
	assert.equal((await command({ action: 'history', owner }))[0].state, 'failed');
	assert.deepEqual(await command({ action: 'history', owner: other }), []);
	const declined = await read('evt_declined');
	assert.equal(declined.kind, 'charge.failed');
	assert.equal(declined.payload.reason, 'fixture declined payment');

	const paid = event('evt_payment_retry', 'invoice.paid', 'in_notes_retry', { id: 'notes:' + owner });
	const table = edition.name === 'TypeScript' ? 'billing_charges' : 'db3_billing_invoices';
	await admin.query("CREATE TRIGGER ??.refuse_webhook_apply BEFORE UPDATE ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused invoice write'",
		[schema, schema, table]);
	try {
		assert.deepEqual(await send(paid, 500), { message: 'Billing webhook could not be applied.' });
		assert.equal((await command({ action: 'history', owner }))[0].state, 'failed');
		const pending = await read('evt_payment_retry');
		assert.equal(pending.processed, null);
		assert.equal(pending.error, 'apply_failed');
		assert.deepEqual(Object.keys(pending.payload).sort(),
			['amount', 'customerId', 'eventId', 'providerId', 'type']);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_webhook_apply', [schema]);
	}
	await Promise.all([send(paid, 200), send(paid, 200)]);
	const applied = await read('evt_payment_retry');
	assert.ok(applied.processed);
	assert.equal(applied.error, null);
	assert.equal((await command({ action: 'history', owner }))[0].state, 'paid');
	await send(paid, 200);
	assert.deepEqual(await read('evt_payment_retry'), applied);
	await send(event('evt_unhandled', 'customer.created', 'cus_notes'), 200);
	assert.equal((await read('evt_unhandled')).kind, 'ignored');
}

/** Tests saved-card lookups, idempotent default writes, and saved local replay during provider outages. */
async function savedCardDelivery(context, command, send, read, stripe, restart) {
	const { admin, schema, edition } = context;
	const at = december.start;
	await command({ action: 'configure', owner: cardOwner, at, savedCard: true });
	await command({ action: 'configure', owner: cardOwner, at, savedCard: false });
	const setup = snapshot('evt_card_setup', 'checkout.session.completed', {
		id: 'cs_notes_card', mode: 'setup', customer: { id: cardCustomer }, setup_intent: 'seti_notes_card',
	});
	await send(setup, 400, { header: '' });
	assert.equal(stripe.calls.length, 0);
	assert.equal(await read('evt_card_setup'), undefined);
	stripe.failOnce('/v1/payment_methods/pm_notes_setup');
	assert.deepEqual(await send(setup, 503), { message: 'Billing provider lookup is unavailable.' });
	assert.equal(stripe.defaults.size, 0);
	assert.equal(await read('evt_card_setup'), undefined);
	await send(setup, 200);
	const display = { brand: 'visa', last4: '4444', expMonth: 12, expYear: 2050 };
	const saved = await read('evt_card_setup');
	assert.deepEqual(saved.payload, { eventId: 'evt_card_setup', type: 'card.saved', customerId: cardCustomer,
		card: { ...display, fingerprint: 'fp_notes_setup', country: 'GB' } });
	assert.equal(stripe.defaults.get(cardCustomer), 'pm_notes_setup');
	assert.deepEqual((await command({ action: 'account', owner: cardOwner, at })).standing.card, display);
	await restart();
	const beforeDuplicate = stripe.calls.length;
	stripe.failOnce('/v1/setup_intents/seti_notes_card');
	await send(setup, 400, { header: '' });
	await Promise.all([send(setup, 200), send(setup, 200)]);
	assert.equal(stripe.calls.length, beforeDuplicate);
	assert.equal(stripe.idempotent.size, 1);
	const expectedKey = 'db3:setup:' + createHash('sha256').update('seti_notes_card').digest('hex');
	assert.deepEqual(stripe.calls.filter(call => call.method === 'POST').map(call => call.key), [expectedKey]);
	assert.deepEqual(await read('evt_card_setup'), saved);

	const changed = snapshot('evt_card_replaced', 'customer.updated', {
		id: cardCustomer, invoice_settings: { default_payment_method: { id: 'pm_notes_replacement' } },
	}, { invoice_settings: { default_payment_method: 'pm_notes_setup' } });
	const table = edition.name === 'TypeScript' ? 'billing_accounts' : 'db3_billing_invoice_accounts';
	await admin.query("CREATE TRIGGER ??.refuse_card_apply BEFORE UPDATE ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused card write'",
		[schema, schema, table]);
	try {
		await send(changed, 500);
		const pending = await read('evt_card_replaced');
		assert.equal(pending.processed, null);
		assert.equal(pending.error, 'apply_failed');
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_card_apply', [schema]);
	}
	assert.deepEqual((await command({ action: 'account', owner: cardOwner, at })).standing.card, display);
	const beforeReplay = stripe.calls.length;
	stripe.failOnce('/v1/payment_methods/pm_notes_replacement');
	await send(changed, 200);
	await command({ action: 'replay-webhook', eventId: 'evt_card_replaced', at });
	assert.equal(stripe.calls.length, beforeReplay);
	const replacement = { brand: 'mastercard', last4: '1234', expMonth: 1, expYear: 2051 };
	assert.deepEqual((await command({ action: 'account', owner: cardOwner, at })).standing.card, replacement);
	const replaced = await read('evt_card_replaced');
	assert.ok(replaced.processed);
	assert.equal(replaced.error, null);
	assert.deepEqual(replaced.payload.card, { ...replacement, fingerprint: 'pm_notes_replacement', country: null });

	await send(snapshot('evt_card_unrelated', 'customer.updated', { id: cardCustomer }, { email: 'before@example.invalid' }), 200);
	assert.equal((await read('evt_card_unrelated')).kind, 'ignored');
	await send(snapshot('evt_card_removed', 'customer.updated', { id: cardCustomer, invoice_settings: { default_payment_method: null } },
		{ invoice_settings: { default_payment_method: 'pm_notes_replacement' } }), 200);
	assert.deepEqual((await read('evt_card_removed')).payload, { eventId: 'evt_card_removed', customerId: cardCustomer, type: 'card.removed' });
	const cleared = await command({ action: 'account', owner: cardOwner, at });
	assert.equal(cleared.standing.card, null);
	assert.equal(cleared.hasBilling, false);
	assert.equal(stripe.calls.length, beforeReplay);
}

/** Tests signed adjustments against their scoped invoices and safe retry after provider failure. */
async function reversalDelivery({ invoke }, command, send, read, stripe) {
	/** Reads a settled invoice using its billed UTC month. */
	async function invoice(billedOwner, period) {
		return (await command({ action: 'history', owner: billedOwner })).find(row => row.periodStart.startsWith(period.start.slice(0, 10)));
	}
	const at = december.end;
	const paid = await invoice(owner, october);
	const charge = { id: 'ch_notes_refund', customer: 'notes:' + owner, payment_intent: 'pi_notes_refund', amount_refunded: 13 };
	await send(snapshot('evt_refund_unlinked', 'charge.refunded', { ...charge, payment_intent: 'pi_notes_unlinked' }), 200);
	assert.equal((await read('evt_refund_unlinked')).kind, 'ignored');
	await send(snapshot('evt_refund_other', 'charge.refunded', { ...charge, customer: 'notes:' + other }), 200);
	assert.equal((await invoice(owner, october)).state, 'paid');
	await send(snapshot('evt_refund', 'charge.refunded', charge), 200);
	const refunded = await invoice(owner, october);
	assert.equal(refunded.state, 'refunded');
	assert.equal(refunded.paidAt, paid.paidAt);
	assert.deepEqual((await read('evt_refund')).payload, {
		eventId: 'evt_refund', type: 'charge.refunded', customerId: 'notes:' + owner, providerId: 'in_notes_early', amount: 13,
	});
	assert.equal((await command({ action: 'account', owner, at })).standing.status, 'active');

	const dispute = snapshot('evt_dispute', 'charge.dispute.created', { id: 'dp_notes_dispute', charge: { id: 'ch_notes_dispute' }, amount: 13 });
	stripe.failOnce('/v1/invoice_payments');
	await send(dispute, 503);
	assert.equal(await read('evt_dispute'), undefined);
	assert.equal((await invoice(owner, november)).state, 'paid');
	await send(dispute, 200);
	assert.equal((await command({ action: 'spend', owner, at, monthly: 1 })).reason, 'suspended');
	assert.equal((await invoice(owner, november)).state, 'disputed');
	assert.deepEqual((await read('evt_dispute')).payload, {
		eventId: 'evt_dispute', type: 'charge.disputed', customerId: 'notes:' + owner, providerId: 'in_notes_retry', amount: 13,
	});
	assert.equal((await command({ action: 'account', owner: other, at })).standing.status, 'active');
	await invoke('notes:usage:record', other, 'signed-warning-use', 'export.use', '1', '2026-12-12T00:00:00Z');
	await command({ action: 'close', ...december, at, payment: { status: 'paid', providerId: 'in_notes_warning' } });
	await send(snapshot('evt_warning', 'radar.early_fraud_warning.created', { id: 'issfr_notes_warning', charge: 'ch_notes_warning' }), 200);
	await send(event('evt_warning_late_payment', 'invoice.paid', 'in_notes_warning', 'notes:' + other), 200);
	assert.equal((await invoice(other, december)).state, 'disputed');
	assert.equal((await command({ action: 'spend', owner: other, at, monthly: 1 })).reason, 'suspended');
	assert.deepEqual((await read('evt_warning')).payload, {
		eventId: 'evt_warning', type: 'charge.fraud_warning', customerId: 'notes:' + other, providerId: 'in_notes_warning',
	});
}

/** Runs the Notes web role and trusted console against one isolated edition schema. */
async function exercise(context) {
	const { admin, schema, edition, env, invoke, root } = context;
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const secret = 'whsec_fixture_' + randomBytes(20).toString('hex');
	const stripe = await runNotesStripeFixture({ owner: 'notes:' + owner, other: 'notes:' + other, card: cardCustomer });
	const host = {
		...edition, ...roles[edition.name], env: { ...env, APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
			DB3_DEMO_PORT: String(port), DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret, DB3_NOTES_STRIPE_API_KEY: stripe.apiKey,
			DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin },
	};
	let stop;
	/** Replaces the web process while retaining its disposable MariaDB state. */
	async function restart() {
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
	}
	/** Runs a trusted invoice operation from a fresh process. */
	const command = input => applyInvoiceCommand(invoke, root, input);
	/** Sends a signed event through the ordinary Notes HTTP route. */
	const send = (...args) => post(origin, secret, ...args);
	/** Reads an event receipt from this edition's installed database. */
	const read = id => receipt(admin, schema, edition, id);
	try {
		stop = await start(host);
		await earlyDelivery(context, command, send, read, restart);
		await failedDelivery(context, command, send, read);
		await savedCardDelivery(context, command, send, read, stripe, restart);
		await reversalDelivery(context, command, send, read, stripe);
		console.log(edition.name + ' Notes passed signed invoices, saved cards, refunds, disputes, fraud warnings and replay');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase(
	'workflows.stripe-webhooks.v1', context.edition.name, () => exercise(context),
));
