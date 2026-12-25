import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { applyCreditCommand, applyInvoiceCommand, deliverStripeWebhook, readStripeReceipt, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { runStripeInvoicingFixture } from './notes-stripe-invoicing-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-billing-plans.mjs GO_CHECKOUT RUST_CHECKOUT');

const basic = 'notes-basic';
const pro = 'notes-pro';
const returnUrl = 'https://notes.example.test/billing';
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Records plan changes through the trusted console and inspects the same usage and wallets. */
async function exerciseSelection({ invoke, root }) {
	const owner = 'plan-change-owner';
	const first = '2026-10-10T00:00:00Z';
	const switched = '2026-10-11T00:00:00Z';
	const stopped = '2026-10-12T00:00:00Z';
	/** Applies a trusted plan selection through the normal invoice command. */
	const command = input => applyInvoiceCommand(invoke, root, { owner, at: first, ...input });
	/** Reads or debits the plan's owner-wide credit allowance at an explicit cutoff. */
	const credit = (bucket, at, input = { op: 'balance' }) => applyCreditCommand(invoke, root, { ownerId: owner, bucket, at, ...input });
	assert.deepEqual(await command({ action: 'plan' }), { plan: null });
	await assert.rejects(command({ action: 'set-plan', plan: 'no-such-plan' }), /not in db3\/billing\.json/i);
	assert.deepEqual(await command({ action: 'set-plan', plan: basic }), { plan: basic });
	assert.equal((await credit('ai', first)).available, 30);
	await credit('ai', first, { op: 'spend', source: 'notes', key: 'plan-summary', credits: 5 });
	assert.deepEqual(await command({ action: 'set-plan', plan: pro, at: switched }), { plan: pro });
	assert.equal((await credit('ai', switched)).available, 25);
	assert.equal((await credit('search', switched)).available, 7);
	await assert.rejects(command({ action: 'set-plan', at: stopped }));
	assert.deepEqual(await command({ action: 'plan' }), { plan: pro });
	assert.deepEqual(await command({ action: 'set-plan', plan: null, at: stopped }), { plan: null });
	assert.equal((await credit('ai', stopped)).available, 25);
	assert.equal((await credit('search', stopped)).available, 7);
	assert.equal((await credit('ai', '2026-11-12T00:00:00Z')).available, 0);
	assert.equal((await credit('search', '2026-11-12T00:00:00Z')).available, 0);
	const preview = await invoke('notes:usage:preview', owner, '2026-10-15T00:00:00Z');
	assert.deepEqual(preview.lines.filter(line => line.resourceId === 'plan').map(({ price, quantity }) => [price, quantity]).sort(),
		[['plan.notes-basic', 24], ['plan.notes-pro', 24]]);

	const deferred = 'plan-deferred-owner';
	await command({ action: 'set-plan', owner: deferred, plan: basic, billFrom: stopped });
	assert.equal((await applyCreditCommand(invoke, root, { op: 'balance', ownerId: deferred, bucket: 'ai', at: first })).available, 30);
	assert.equal((await invoke('notes:usage:preview', deferred, switched)).lines.length, 0);
	assert.equal((await invoke('notes:usage:preview', deferred, '2026-10-13T00:00:00Z')).lines.find(line => line.resourceId === 'plan').quantity, 24);
}

/** Checks a prepaid plan's first recurring line and preserved no-card standing at renewal. */
async function checkFreePlan({ invoke, root }, owner, invoice, command, credit) {
	assert.equal(invoice.state, 'paid');
	assert.equal(invoice.amount, 0);
	const at = new Date(invoice.periodStart);
	const monthEnd = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 2, 0));
	const renewal = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, Math.min(at.getUTCDate(), monthEnd.getUTCDate()), at.getUTCHours(), at.getUTCMinutes()));
	const close = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 2, 1)).toISOString();
	const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
	const cutoff = new Date(Math.min(renewal.getTime() + 2 * 3_600_000, Date.parse(close) - 1000));
	const opened = await command({ action: 'account', owner });
	assert.equal(opened.hasBilling, false);
	assert.equal(opened.standing.status, 'active');
	assert.equal((await credit(owner, 'search')).available, 12);
	assert.equal((await invoke('notes:usage:preview', owner, renewal.toISOString())).lines.length, 0);
	const preview = await invoke('notes:usage:preview', owner, cutoff.toISOString());
	assert.equal(preview.lines.find(line => line.resourceId === 'plan').quantity, Math.ceil((cutoff - renewal) / 3_600_000));

	await applyInvoiceCommand(invoke, root, { action: 'close', start, end: close, at: close,
		payment: { status: 'failed', providerId: 'in_notes_plan_renewal' } });
	const history = await command({ action: 'history', owner });
	assert.equal(history.length, 2);
	assert.equal(history.find(row => row.id !== invoice.id).state, 'failed');
	const { standing } = await command({ action: 'account', owner, at: close });
	assert.equal(standing.status, 'past_due');
	assert.equal(new Date(standing.graceEndsAt).toISOString(), new Date(Date.parse(close) + 3 * 86_400_000).toISOString());
}

/** Tests the two commit points by first blocking a wallet write and then blocking the app listener. */
async function exerciseCheckout(context) {
	const { admin, consoleWith, edition, env, invoke, root, schema } = context;
	const owner = 'notes-paid-plan';
	const freeOwner = 'notes-free-plan';
	const at = new Date().toISOString();
	const origin = 'http://127.0.0.1:' + await availablePort();
	const secret = 'whsec_fixture_' + randomBytes(18).toString('hex');
	const stripe = await runStripeInvoicingFixture();
	const stripeEnv = { DB3_NOTES_STRIPE_API_KEY: stripe.apiKey, DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin };
	const billingConsole = consoleWith({ ...stripeEnv, DB3_NOTES_INVOICE_SIMULATION: '', DB3_NOTES_INVOICE_PROVIDER: 'stripe' });
	const outbox = join(root, 'plan-started-' + edition.name);
	const notice = join(outbox, 'latest.json');
	/** Runs the normal billing command with isolated Stripe credentials when needed. */
	const command = input => applyInvoiceCommand(billingConsole, root, { owner, at, ...input });
	/** Reads a plan's immediately available credit balance. */
	const credit = (ownerId, bucket) => applyCreditCommand(invoke, root, { ownerId, bucket, at: new Date().toISOString(), op: 'balance' });
	/** Returns the simulator ID created by a real hosted Checkout request. */
	async function open(target, plan) {
		const { url } = await command({ action: 'plan-checkout', owner: target, plan, name: target, email: target + '@example.test', returnUrl });
		return new URL(url).pathname.split('/').at(-1);
	}
	/** Posts a signed completed Checkout to the running Notes web process. */
	const send = (id, checkout, status) => deliverStripeWebhook(origin, secret, id, 'checkout.session.completed', checkout, status);
	let stop;
	try {
		stop = await start({ ...edition, ...roles[edition.name], env: { ...env, ...stripeEnv, APP_ORIGIN: origin,
			HOST: '127.0.0.1', PORT: new URL(origin).port, DB3_DEMO_PORT: new URL(origin).port, DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret,
			DB3_NOTES_PLAN_STARTED_FILE: notice } });
		await assert.rejects(open(owner, basic), /not paid up front/);
		assert.equal(stripe.requests.length, 0);
		const checkout = await open(owner, pro);
		assert.deepEqual(await command({ action: 'plan' }), { plan: null });
		const paid = stripe.completeCheckout(checkout);
		const allowances = edition.name === 'TypeScript' ? 'billing_credit_allowances' : 'db3_credit_allowances';
		await admin.query("CREATE TRIGGER ??.refuse_plan_allowance BEFORE INSERT ON ??.?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused plan allowance'",
			[schema, schema, allowances]);
		try {
			await send('evt_plan_paid', paid, 500);
			const saved = await readStripeReceipt(context, 'evt_plan_paid');
			assert.equal(saved.processed, null);
			assert.equal(saved.error, 'apply_failed');
			assert.deepEqual(saved.payload.purchase, { plan: pro });
			assert.equal(saved.payload.providerId, paid.invoice);
			assert.deepEqual(await command({ action: 'history' }), []);
			assert.deepEqual(await command({ action: 'plan' }), { plan: null });
			assert.equal((await credit(owner, 'ai')).available, 0);
		} finally {
			await admin.query('DROP TRIGGER ??.refuse_plan_allowance', [schema]);
		}
		const calls = stripe.requests.length;
		await send('evt_plan_paid', paid, 500);
		assert.equal(stripe.requests.length, calls);
		assert.equal((await readStripeReceipt(context, 'evt_plan_paid')).processed, null);
		assert.deepEqual(await command({ action: 'plan' }), { plan: pro });
		assert.equal((await credit(owner, 'ai')).available, 50);
		assert.equal((await credit(owner, 'search')).available, 12);
		assert.equal((await command({ action: 'account' })).standing.card.last4, '1111');
		const paidHistory = await command({ action: 'history' });
		assert.equal(paidHistory.length, 1);
		assert.equal(paidHistory[0].state, 'paid');
		assert.deepEqual(paidHistory[0].lines, [{ price: 'plan.notes-pro', label: 'Notes Pro: first month', unit: 'month', quantity: 1, amount: 672 }]);

		await mkdir(outbox, { mode: 0o700 });
		const replay = consoleWith({ DB3_NOTES_PLAN_STARTED_FILE: notice });
		await applyInvoiceCommand(replay, root, { action: 'replay-webhook', eventId: 'evt_plan_paid', at: new Date().toISOString() });
		await send('evt_plan_paid', paid);
		assert.ok((await readStripeReceipt(context, 'evt_plan_paid')).processed);
		assert.deepEqual(JSON.parse(await readFile(notice, 'utf8')), { ownerId: owner, plan: pro });
		await rm(notice);
		await command({ action: 'set-plan', plan: null, at: new Date().toISOString() });
		await send('evt_same_plan_checkout', paid);
		await assert.rejects(readFile(notice), { code: 'ENOENT' });
		assert.deepEqual(await command({ action: 'plan' }), { plan: null });
		assert.equal((await command({ action: 'history' })).length, 1);
		assert.equal((await credit(owner, 'search')).available, 12);
		await deliverStripeWebhook(origin, secret, 'evt_plan_refunded', 'charge.refunded',
			{ customer: paid.customer, payment_intent: paid.payment_intent.id, amount_refunded: paid.amount_total });
		assert.equal((await command({ action: 'history' }))[0].state, 'refunded');

		const free = stripe.completeCheckout(await open(freeOwner, pro), { free: true });
		await send('evt_free_plan', free);
		assert.equal((await readStripeReceipt(context, 'evt_free_plan')).payload.providerId, 'checkout:' + free.id);
		assert.deepEqual(await command({ action: 'plan', owner: freeOwner }), { plan: pro });
		assert.deepEqual(JSON.parse(await readFile(notice, 'utf8')), { ownerId: freeOwner, plan: pro });
		const [freeInvoice] = await command({ action: 'history', owner: freeOwner });
		await checkFreePlan(context, freeOwner, freeInvoice, command, credit);
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

/** Exercises catalog, plan changes and upfront payment in one migrated Notes installation. */
async function exercise(context) {
	await exerciseSelection(context);
	await exerciseCheckout(context);
	console.log(context.edition.name + ' Notes passed plan changes, allowances, prepaid Checkout, redelivery and renewal');
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase(
	'workflows.stripe-plans.v1', context.edition.name, () => exercise(context),
));
