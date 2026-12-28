import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { applyCreditCommand, applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, prepare, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { runStripeInvoicingFixture } from './notes-stripe-invoicing-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-auto-top-ups.mjs GO_CHECKOUT RUST_CHECKOUT');
const owner = 'notes-auto-top-up-owner';
const customer = 'cus_notes_1';
const bucket = 'ai';
const pack = 'notes-20';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Delivers a verified card or invoice snapshot through the ordinary Notes web role. */
async function webhook(origin, secret, id, type, snapshot) {
	const body = Buffer.from(JSON.stringify({ id, object: 'event', type, data: { object: snapshot } }));
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
	const response = await fetch(origin + '/api/notes/billing/webhook', {
		method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
		body, signal: AbortSignal.timeout(12_000),
	});
	const payload = await response.json();
	assert.equal(response.status, 200, JSON.stringify(payload));
	assert.deepEqual(payload, { received: true });
}

/** Holds one provider response while another process debits and finds the same automatic purchase. */
async function concurrentDebits(stripe, credit, setup, read) {
	const wallet = 'note:concurrent-refill';
	await setup(wallet, 12);
	const calls = stripe.requests.length;
	assert.equal((await read(wallet)).available, 12);
	assert.deepEqual(await credit(wallet, { op: 'can-start' }), { allowed: true });
	assert.equal(stripe.requests.length, calls);
	const pending = Promise.withResolvers();
	const release = Promise.withResolvers();
	stripe.beforePaymentResponse(() => {
		pending.resolve();
		return release.promise;
	});
	const first = credit(wallet, { op: 'spend', key: 'refill-debit-a', source: 'notes', credits: 3 });
	let other;
	try {
		await Promise.race([pending.promise, first.then(() => assert.fail('first debit completed before starting a refill'))]);
		other = await credit(wallet, { op: 'spend', key: 'refill-debit-b', source: 'notes', credits: 2 });
	} finally {
		release.resolve();
		await first;
	}
	assert.equal(other.available, 7);
	const [invoice] = stripe.invoices.values();
	assert.equal(stripe.invoices.size, 1);
	assert.equal(invoice.lines.length, 1);
	assert.equal(invoice.paidRequests, 1);
	assert.equal((await read(wallet)).available, 27);
	assert.equal((await read('')).available, 0);
	const beforeReplay = stripe.requests.length;
	await credit(wallet, { op: 'spend', key: 'refill-debit-a', source: 'notes', credits: 3 });
	assert.equal((await read(wallet)).available, 27);
	assert.equal(stripe.requests.length, beforeReplay);
	await credit(wallet, { op: 'set-auto-top-up', pack: null });
	await credit(wallet, { op: 'spend', key: 'refill-disabled-debit', source: 'notes', credits: 18 });
	assert.equal((await read(wallet)).available, 9);
	assert.equal(stripe.invoices.size, 1);
}

/** Reports the refused hold while a refill awaits bank authentication, then checks the successful retry. */
async function refillOnRefusedHold(stripe, credit, setup, read, send, history, until) {
	const wallet = 'note:refill-challenge';
	await setup(wallet, 1);
	stripe.payment('challenge');
	const hold = { op: 'hold', key: 'hold-needs-top-up', credits: 2, until };
	/** Confirms the command reported both insufficient credits and the started refill. */
	const refilling = error => /top-up has started/i.test(error.stderr ?? error.message);
	await assert.rejects(credit(wallet, hold), refilling);
	const invoice = stripe.invoices.get('in_notes_2');
	assert.equal(invoice.paidRequests, 1);
	const receipt = (await history()).find(row => row.wallet === wallet);
	assert.equal(receipt.state, 'pending');
	assert.equal(receipt.payUrl, `https://invoice.stripe.test/${invoice.id}`);
	const beforeRetry = stripe.requests.length;
	await assert.rejects(credit(wallet, hold), refilling);
	assert.equal(stripe.requests.length, beforeRetry);
	assert.deepEqual(await read(wallet), { available: 1, extra: 1, held: 0, owed: 0 });
	invoice.status = 'paid';
	await send('evt_refill_authenticated', 'invoice.paid', { id: invoice.id, customer, amount_paid: 100 });
	assert.deepEqual(await credit(wallet, hold), { available: 19, extra: 21, held: 2, owed: 0 });
	assert.equal(stripe.invoices.size, 2);
}

/** Verifies that replaying failed refills or settled usage never submits another charge for that operation. */
async function declineAndRecover(stripe, credit, setup, read, history) {
	const wallet = 'note:refill-recovery';
	await setup(wallet, 11);
	stripe.payment('decline');
	const settle = { op: 'settle', key: 'refill-settlement', source: 'notes', total: 2 };
	assert.equal((await credit(wallet, settle)).spent, 2);
	assert.equal((await read(wallet)).available, 9);
	assert.equal((await history()).find(row => row.wallet === wallet).state, 'failed');
	assert.equal((await credit(wallet, settle)).spent, 0);
	assert.equal(stripe.invoices.size, 3);

	stripe.payment('paid');
	stripe.dropAfter('/v1/invoices/in_notes_4/pay');
	await credit(wallet, { op: 'spend', key: 'refill-lost-response', source: 'notes', credits: 1 });
	assert.equal((await read(wallet)).available, 8);
	assert.equal(stripe.invoices.get('in_notes_4').status, 'paid');
	await credit(wallet, { op: 'spend', key: 'refill-reconciled-on-next-debit', source: 'notes', credits: 1 });
	assert.equal((await read(wallet)).available, 27);
	assert.equal(stripe.invoices.size, 4);
	assert.equal(stripe.invoices.get('in_notes_4').paidRequests, 1);
}

/** Keeps settlement available to work that ran before a dispute without admitting a new refill. */
async function checkSuspendedRefill(stripe, credit, read, send, command) {
	const wallet = 'note:refill-recovery';
	await send('evt_refill_disputed', 'charge.dispute.created', { charge: 'ch_in_notes_4', amount: 100 });
	assert.equal((await command({ action: 'account', owner })).standing.status, 'suspended');
	assert.equal((await read(wallet)).available, 7);
	const requests = stripe.requests.length;
	const settled = await credit(wallet, { op: 'settle', key: 'accepted-before-suspension', source: 'notes', total: 1 });
	assert.equal(settled.spent, 1);
	assert.equal(settled.balance.available, 6);
	assert.equal(stripe.requests.length, requests);
}

/** Runs each edition's actual wallet commands with isolated MariaDB and simulated Stripe. */
async function exercise({ consoleWith, edition, env, root }) {
	const useCompiledWeb = edition.name === 'TypeScript' && Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP);
	if (useCompiledWeb) {
		prepare('Build installed TypeScript Notes server', edition.command,
			[...edition.prefix, 'build:server', '--entry', 'server/index.ts'], edition.cwd, env);
	}
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const secret = 'whsec_fixture_' + randomBytes(18).toString('hex');
	const stripe = await runStripeInvoicingFixture();
	const stripeEnv = { DB3_NOTES_INVOICE_SIMULATION: '', DB3_NOTES_INVOICE_PROVIDER: 'stripe',
		DB3_NOTES_STRIPE_API_KEY: stripe.apiKey, DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin };
	const run = consoleWith(stripeEnv);
	const at = new Date().toISOString();
	const until = new Date(Date.now() + 60_000).toISOString();
	/** Calls the normal Notes credit command for this wallet. */
	const credit = (wallet, input) => applyCreditCommand(run, root, { ownerId: owner, wallet, bucket, at, ...input });
	/** Reads only committed credits from a fresh console invocation. */
	const read = wallet => credit(wallet, { op: 'balance' });
	/** Reads completed and pending automatic purchases for the authorized owner. */
	const history = () => command({ action: 'credit-purchases', owner });
	/** Runs one verified billing console operation at the fixture's clock. */
	const command = input => applyInvoiceCommand(run, root, { at, ...input });
	/** Sends a Stripe provider event to the installed route. */
	const send = (...input) => webhook(origin, secret, ...input);
	/** Funds a synthetic wallet and installs its authorized selection. */
	async function setup(wallet, credits) {
		await credit(wallet, { op: 'grant', credits, key: 'grant:' + wallet, source: 'fixture' });
		await credit(wallet, { op: 'set-auto-top-up', pack });
		assert.ok((await credit(wallet, { op: 'auto-top-ups' })).some(item => item.wallet === wallet && item.pack === pack && item.bucket === bucket));
	}
	let stop;
	try {
		const role = roles[edition.name];
		stop = await start({ ...edition, ...role, args: useCompiledWeb ? ['dist-server/index.mjs'] : role.args,
			env: { ...env, ...stripeEnv, APP_ORIGIN: origin, HOST: '127.0.0.1',
			PORT: String(port), DB3_DEMO_PORT: String(port), DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret } });
		await applyInvoiceCommand(run, root, { action: 'card-setup', owner, at, name: 'Notes cardholder', email: 'billing@example.test', returnUrl: 'https://notes.example.test/billing' });
		await send('evt_refill_card', 'checkout.session.completed', { id: 'cs_notes_setup_1', mode: 'setup', customer, setup_intent: 'seti_notes_outbound' });
		await concurrentDebits(stripe, credit, setup, read);
		await refillOnRefusedHold(stripe, credit, setup, read, send, history, until);
		await declineAndRecover(stripe, credit, setup, read, history);
		await checkSuspendedRefill(stripe, credit, read, send, command);
		assert.deepEqual((await credit('', { op: 'auto-top-ups' })).map(item => item.wallet).sort(), ['note:refill-challenge', 'note:refill-recovery']);
		console.log(edition.name + ' Notes passed scoped automatic top-ups, overlapping debits, authentication, declines and lost responses');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase('ai.wallet-auto-refill.v1', context.edition.name, () => exercise(context)));
