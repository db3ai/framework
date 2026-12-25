import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { applyCreditCommand, applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, start } from './notes-process-fixture.mjs';
import { runStripeInvoicingFixture } from './notes-stripe-invoicing-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-saved-card-packs.mjs GO_CHECKOUT RUST_CHECKOUT');

const owner = 'notes-saved-card';
const freeOwner = 'notes-complimentary-pack';
const wallet = 'note:saved-card';
const bucket = 'ai';
const pack = 'notes-20';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Signs the exact Stripe snapshot and sends it to the real Notes endpoint. */
async function webhook(origin, secret, id, type, object, status = 200) {
	const body = Buffer.from(JSON.stringify({ id, object: 'event', type, data: { object } }));
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
	const response = await fetch(origin + '/api/notes/billing/webhook', {
		method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
		body, signal: AbortSignal.timeout(12_000),
	});
	const payload = await response.json();
	assert.equal(response.status, status, JSON.stringify(payload));
	if (status === 200) assert.deepEqual(payload, { received: true });
}

/** Recovers a saved draft across provider key expiry and commits a verified payment exactly once. */
async function recoverPack({ admin, schema, edition }, stripe, buy, history, credit, send) {
	const key = 'notes-summary-pack';
	stripe.dropAfter('/v1/invoiceitems');
	await assert.rejects(buy(key), /Command failed/);
	const draft = stripe.invoices.get('in_notes_1');
	assert.equal(draft.status, 'draft');
	assert.equal(draft.lines.length, 1);
	assert.equal(draft.paidRequests, 0);
	assert.equal((await history())[0].state, 'pending');
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 0);
	const table = edition.name === 'TypeScript' ? 'billing_charges' : 'db3_billing_credit_purchases';
	const [bound] = await admin.query('SELECT provider_id FROM ??.?? WHERE provider_id=?', [schema, table, draft.id]);
	assert.equal(bound.length, 1);

	stripe.expireKeys();
	stripe.dropAfter('/v1/invoices/' + draft.id + '/pay');
	await assert.rejects(buy(key), /Command failed/);
	assert.equal(stripe.invoices.size, 1);
	assert.equal(draft.status, 'paid');
	assert.equal(draft.lines.length, 1);
	assert.equal(draft.paidRequests, 1);

	const paid = { id: draft.id, customer: draft.customer, amount_paid: 100 };
	await admin.query(`CREATE TRIGGER ??.refuse_saved_pack BEFORE INSERT ON ??.?? FOR EACH ROW
		SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused paid pack grant'`, [schema, schema, edition.grants]);
	try {
		await send('evt_saved_pack_paid', 'invoice.paid', paid, 500);
		assert.equal((await history())[0].state, 'pending');
		assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 0);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_saved_pack', [schema]);
	}
	const before = stripe.requests.length;
	await Promise.all([send('evt_saved_pack_paid', 'invoice.paid', paid), send('evt_saved_pack_paid', 'invoice.paid', paid)]);
	assert.deepEqual(await buy(key), { status: 'paid' });
	assert.deepEqual(await history(), [{ state: 'paid', amount: 100, currency: 'usd', bucket, wallet, credits: 20 }]);
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 20);
	assert.equal((await credit(owner, '', { op: 'balance' })).available, 0);
	await assert.rejects(buy(key, { wallet: 'another-note' }), /(?:purchase key|Command failed)/i);
	assert.equal(stripe.requests.length, before);
	return draft;
}

/** Keeps authentication and declines separate from new credit grants and metered standing. */
async function checkPaymentOutcomes(stripe, buy, credit, send, account) {
	stripe.payment('challenge');
	const challenge = { status: 'pending', payUrl: 'https://invoice.stripe.test/in_notes_2' };
	assert.deepEqual(await buy('needs-confirmation'), challenge);
	const before = stripe.requests.length;
	assert.deepEqual(await buy('needs-confirmation'), challenge);
	assert.equal(stripe.requests.length, before);
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 20);
	const invoice = stripe.invoices.get('in_notes_2');
	await send('evt_saved_wrong_customer', 'invoice.paid', { id: invoice.id, customer: 'cus_other', amount_paid: 100 });
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 20);
	invoice.status = 'paid';
	await send('evt_saved_confirmed', 'invoice.paid', { id: invoice.id, customer: invoice.customer, amount_paid: 100 });
	await send('evt_saved_stale_decline', 'invoice.payment_failed', { id: invoice.id, customer: invoice.customer });
	assert.deepEqual(await buy('needs-confirmation'), { status: 'paid' });
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 40);

	stripe.payment('decline');
	/** Delivers the decline while the console still awaits the provider response. */
	stripe.beforePaymentResponse(async () => {
		const declined = stripe.invoices.get('in_notes_3');
		await send('evt_saved_declined', 'invoice.payment_failed', { id: declined.id, customer: declined.customer });
	});
	const declined = { status: 'failed', payUrl: 'https://invoice.stripe.test/in_notes_3' };
	assert.deepEqual(await buy('declined-card'), declined);
	assert.deepEqual(await buy('declined-card'), declined);
	assert.equal(stripe.invoices.get('in_notes_3').paidRequests, 1);
	assert.equal((await credit(owner, wallet, { op: 'balance' })).available, 40);
	assert.equal((await account()).standing.status, 'active');
}

/** Verifies refund debt and charge identity under simultaneous new purchase requests. */
async function checkRefundAndConcurrency(stripe, buy, credit, send, draft) {
	await credit(owner, wallet, { op: 'spend', credits: 7, source: 'notes', key: 'summary-prepaid' });
	const refund = { id: 'ch_saved_pack', customer: draft.customer, payment_intent: 'pi_' + draft.id, amount_refunded: 100 };
	await send('evt_saved_refund', 'charge.refunded', refund);
	await send('evt_saved_refund_duplicate', 'charge.refunded', refund);
	assert.deepEqual(await buy('notes-summary-pack'), { status: 'failed' });
	assert.deepEqual(await credit(owner, wallet, { op: 'balance' }), { available: 13, extra: 20, held: 0, owed: 7 });
	stripe.payment('paid');
	assert.deepEqual(await Promise.all([buy('concurrent-saved-pack'), buy('concurrent-saved-pack')]), [{ status: 'paid' }, { status: 'paid' }]);
	assert.equal(stripe.invoices.size, 4);
	assert.equal(stripe.invoices.get('in_notes_4').paidRequests, 1);
	assert.deepEqual(await credit(owner, wallet, { op: 'balance' }), { available: 33, extra: 33, held: 0, owed: 0 });
}

/** Exercises the public Notes commands through independent processes and a simulated payment provider. */
async function exercise(context) {
	const { consoleWith, edition, env, invoke, root } = context;
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const secret = 'whsec_fixture_' + randomBytes(18).toString('hex');
	const stripe = await runStripeInvoicingFixture();
	const stripeEnv = { DB3_NOTES_STRIPE_API_KEY: stripe.apiKey, DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin };
	const run = consoleWith({ ...stripeEnv, DB3_NOTES_INVOICE_SIMULATION: '', DB3_NOTES_INVOICE_PROVIDER: 'stripe' });
	const at = new Date().toISOString();
	/** Runs a billing operation through the normal console. */
	const command = input => applyInvoiceCommand(run, root, { at, ...input });
	/** Starts or resumes the named purchase. */
	const buy = (key, overrides = {}) => command({ action: 'pack-buy', owner, bucket, pack, wallet, key, ...overrides });
	/** Reads one account's purchases across fresh console invocations. */
	const history = () => command({ action: 'credit-purchases', owner });
	/** Checks whether a declined pack changed the metered account standing. */
	const account = () => command({ action: 'account', owner });
	/** Reads or debits the selected wallet through the usual credit operations. */
	const credit = (ownerId, wallet, input) => applyCreditCommand(invoke, root, { ownerId, wallet, bucket, at, ...input });
	/** Posts events with the fixture's signing secret. */
	const send = (...args) => webhook(origin, secret, ...args);
	let stop;
	try {
		stop = await start({ ...edition, ...roles[edition.name], env: { ...env, ...stripeEnv, APP_ORIGIN: origin, HOST: '127.0.0.1',
			PORT: String(port), DB3_DEMO_PORT: String(port), DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret } });
		await assert.rejects(buy('notes-summary-pack'), /Command failed/);
		assert.deepEqual(await history(), []);
		assert.equal(stripe.requests.length, 0);
		await command({ action: 'configure', owner: freeOwner, complimentary: true });
		assert.deepEqual(await buy('notes-summary-pack', { owner: freeOwner }), { status: 'paid' });
		assert.deepEqual(await buy('notes-summary-pack', { owner: freeOwner }), { status: 'paid' });
		assert.equal((await credit(freeOwner, wallet, { op: 'balance' })).available, 20);
		assert.equal(stripe.requests.length, 0);
		await command({ action: 'card-setup', owner, name: 'Notes cardholder', email: 'billing@example.test', returnUrl: 'https://notes.example.test/billing' });
		await send('evt_saved_pack_card', 'checkout.session.completed', {
			id: 'cs_notes_setup_1', mode: 'setup', customer: 'cus_notes_1', setup_intent: 'seti_notes_outbound',
		});
		const paid = await recoverPack(context, stripe, buy, history, credit, send);
		await checkPaymentOutcomes(stripe, buy, credit, send, account);
		await checkRefundAndConcurrency(stripe, buy, credit, send, paid);
		console.log(edition.name + ' Notes passed saved-card packs, lost responses, authentication, decline, refunds and concurrent replay');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

await withNotesBilling(go, rust, exercise);
