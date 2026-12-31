import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { applyCreditCommand, applyInvoiceCommand, deliverStripeWebhook, readStripeReceipt, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { runStripeInvoicingFixture } from './notes-stripe-invoicing-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-stripe-packs.mjs GO_CHECKOUT RUST_CHECKOUT');

const pack = 'notes-20';
const bucket = 'ai';
const paidOwner = 'notes-pack-paid';
const freeOwner = 'notes-pack-free';
const disputedOwner = 'notes-pack-disputed';
const wallet = 'note:paid-pack';
const returnUrl = 'https://notes.example.test/billing';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Confirms the paid pack and its coupon commit together, then redelivers the saved receipt. */
async function fulfillPaidPack(context, stripe, send, read, open, command, credit, at) {
	const { admin, schema, edition } = context;
	const checkout = await open(paidOwner, wallet);
	const snapshot = stripe.checkouts.get(checkout);
	assert.equal(snapshot.metadata.db3_wallet, wallet);
	assert.deepEqual(await command({ action: 'credit-purchases', owner: paidOwner }), []);
	await send('evt_pack_unpaid', 'checkout.session.completed', snapshot);
	assert.equal((await read('evt_pack_unpaid')).payload.type, 'ignored');
	assert.equal((await credit(paidOwner, wallet, { op: 'balance' })).available, 0);

	const paid = stripe.completeCheckout(checkout);
	const beforeForgery = stripe.requests.length;
	await send('evt_pack_forged', 'checkout.session.completed', paid, 400, false);
	assert.equal(stripe.requests.length, beforeForgery);
	assert.equal(await read('evt_pack_forged'), undefined);
	const native = edition.name !== 'TypeScript';
	await admin.query(`CREATE TRIGGER ??.refuse_pack_coupon BEFORE INSERT ON ??.?? FOR EACH ROW BEGIN
		IF NEW.?? = 'coupon' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused coupon grant'; END IF;
	END`, [schema, schema, edition.grants, native ? 'source_name' : 'source']);
	try {
		await send('evt_pack_paid', 'checkout.session.completed', paid, 500);
		const saved = await read('evt_pack_paid');
		assert.equal(saved.processed, null);
		assert.equal(saved.error, 'apply_failed');
		assert.equal(saved.payload.checkoutId, checkout);
		assert.equal(saved.payload.providerId, paid.invoice);
		assert.deepEqual(saved.payload.purchase, { bucket, wallet, credits: 20 });
		assert.equal(saved.payload.bonusCredits, 5);
		assert.deepEqual(await command({ action: 'credit-purchases', owner: paidOwner }), []);
		assert.equal((await credit(paidOwner, wallet, { op: 'balance' })).available, 0);
		assert.equal((await command({ action: 'account', owner: paidOwner, at })).hasBilling, false);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_pack_coupon', [schema]);
	}
	const beforeReplay = stripe.requests.length;
	await Promise.all([1, 2].map(() => send('evt_pack_paid', 'checkout.session.completed', paid)));
	assert.equal(stripe.requests.length, beforeReplay);
	assert.ok((await read('evt_pack_paid')).processed);
	await send('evt_pack_same_checkout', 'checkout.session.completed', paid);
	assert.deepEqual(await command({ action: 'credit-purchases', owner: paidOwner }), [
		{ state: 'paid', amount: 50, currency: 'usd', bucket, wallet, credits: 20 },
	]);
	assert.deepEqual(await credit(paidOwner, wallet, { op: 'balance' }), { available: 25, extra: 25, held: 0, owed: 0 });
	assert.equal((await credit(paidOwner, '', { op: 'balance' })).available, 0);
	assert.equal((await command({ action: 'account', owner: paidOwner, at })).standing.card.last4, '1111');
	assert.equal(stripe.customers.get(paid.customer).defaultCard, 'pm_notes_pack');
	return paid;
}

/** Fulfills a 100 percent discount even when Stripe did not collect a card or issue a charge. */
async function fulfillFreePack(stripe, send, read, open, command, credit, at) {
	const checkout = await open(freeOwner);
	const free = stripe.completeCheckout(checkout, { free: true });
	await send('evt_pack_free', 'checkout.session.completed', free);
	const applied = await read('evt_pack_free');
	assert.equal(applied.payload.providerId, 'checkout:' + checkout);
	assert.equal(applied.payload.amount, 0);
	assert.equal(applied.payload.card ?? null, null);
	assert.deepEqual(await command({ action: 'credit-purchases', owner: freeOwner }), [
		{ state: 'paid', amount: 0, currency: 'usd', bucket, wallet: null, credits: 20 },
	]);
	assert.equal((await credit(freeOwner, '', { op: 'balance' })).available, 25);
	assert.equal((await command({ action: 'account', owner: freeOwner, at })).hasBilling, false);
	return free;
}

/** Applies a refunded pack to its original wallet and carries spent credits forward as debt. */
async function refundPack(paid, otherCustomer, send, command, credit) {
	const charge = { id: 'ch_notes_paid_pack', customer: paid.customer, payment_intent: paid.payment_intent.id, amount_refunded: 50 };
	await credit(paidOwner, wallet, { op: 'spend', credits: 7, source: 'notes', key: 'stripe-pack-summary' });
	await send('evt_other_customer_pack_refund', 'charge.refunded', { ...charge, customer: otherCustomer });
	assert.equal((await credit(paidOwner, wallet, { op: 'balance' })).available, 18);
	await send('evt_pack_refunded', 'charge.refunded', charge);
	await send('evt_pack_refunded_again', 'charge.refunded', charge);
	assert.equal((await command({ action: 'credit-purchases', owner: paidOwner }))[0].state, 'refunded');
	assert.deepEqual(await credit(paidOwner, wallet, { op: 'balance' }), { available: -2, extra: 5, held: 0, owed: 7 });
	await send('evt_already_refunded_pack', 'checkout.session.completed', paid);
	assert.equal((await credit(paidOwner, wallet, { op: 'balance' })).available, -2);
	await credit(paidOwner, wallet, { op: 'grant', credits: 9, source: 'test', key: 'stripe-pack-debt-repayment' });
	assert.deepEqual(await credit(paidOwner, wallet, { op: 'balance' }), { available: 7, extra: 7, held: 0, owed: 0 });
}

/** Applies an early dispute before exposing paid credits or new checkout access. */
async function earlyDispute(stripe, send, open, command, credit, at) {
	const checkout = await open(disputedOwner);
	const paid = stripe.completeCheckout(checkout, { bonus: false });
	await send('evt_pack_disputed_early', 'charge.dispute.created', { charge: 'ch_notes_pack_3', amount: 50 });
	assert.deepEqual(await command({ action: 'credit-purchases', owner: disputedOwner }), []);
	await send('evt_pack_after_dispute', 'checkout.session.completed', paid);
	assert.equal((await command({ action: 'credit-purchases', owner: disputedOwner }))[0].state, 'disputed');
	assert.equal((await credit(disputedOwner, '', { op: 'balance' })).available, 0);
	assert.equal((await command({ action: 'account', owner: disputedOwner, at })).standing.status, 'suspended');
	const before = stripe.requests.length;
	await assert.rejects(open(disputedOwner), /suspended/);
	assert.equal(stripe.requests.length, before);
}

/** Exercises hosted Checkout and signed credit fulfillment in one migrated, isolated Notes installation. */
async function exercise(context) {
	const { consoleWith, edition, env, invoke, root } = context;
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const secret = 'whsec_fixture_' + randomBytes(18).toString('hex');
	const stripe = await runStripeInvoicingFixture();
	const stripeEnv = { DB3_NOTES_STRIPE_API_KEY: stripe.apiKey, DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin };
	const billingConsole = consoleWith({ ...stripeEnv, DB3_NOTES_INVOICE_SIMULATION: '', DB3_NOTES_INVOICE_PROVIDER: 'stripe' });
	const at = new Date().toISOString();
	/** Calls the normal hosted billing command for this edition. */
	const command = input => applyInvoiceCommand(billingConsole, root, input);
	/** Inspects or spends credits through the regular wallet commands. */
	const credit = (ownerId, wallet, input) => applyCreditCommand(invoke, root, { ownerId, wallet, bucket, at, ...input });
	/** Opens one pack Checkout and returns the fixture's Stripe session identifier. */
	async function open(owner, targetWallet) {
		const { url } = await command({ action: 'pack-checkout', owner, at, name: owner, email: `${owner}@example.test`,
			returnUrl, bucket, pack, ...(targetWallet ? { wallet: targetWallet } : {}) });
		return new URL(url).pathname.split('/').at(-1);
	}
	/** Sends a signed Stripe event to the normal Notes route. */
	const send = (...args) => deliverStripeWebhook(origin, secret, ...args);
	/** Reads only the portable fields of the edition's durable receipt. */
	const read = id => readStripeReceipt(context, id);
	let stop;
	try {
		stop = await start({ ...edition, ...roles[edition.name], env: { ...env, ...stripeEnv,
			APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port), DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret } });
		const paid = await fulfillPaidPack(context, stripe, send, read, open, command, credit, at);
		const free = await fulfillFreePack(stripe, send, read, open, command, credit, at);
		await refundPack(paid, free.customer, send, command, credit);
		await earlyDispute(stripe, send, open, command, credit, at);
		console.log(edition.name + ' Notes passed paid and no-cost credit pack checkout, coupon rollback, replay, refunds and early disputes');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase(
	'workflows.stripe-credit-packs.v1', context.edition.name, () => exercise(context),
));
