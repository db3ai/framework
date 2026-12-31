import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { applyInvoiceCommand, withNotesBilling } from './notes-billing-fixture.mjs';
import { availablePort, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { runStripeInvoicingFixture } from './notes-stripe-invoicing-fixture.mjs';

const [go, rust, ...rest] = process.argv.slice(2);
assert.ok(go && rust && !rest.length, 'Usage: node contracts/test-notes-stripe-invoicing.mjs GO_CHECKOUT RUST_CHECKOUT');

const owner = 'hosted-notes-owner';
const customer = 'cus_notes_1';
const returnUrl = 'https://notes.example.test/billing';
const january = ['2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z'];
const february = [january[1], '2027-03-01T00:00:00Z'];
const march = [february[1], '2027-04-01T00:00:00Z'];
const april = [march[1], '2027-05-01T00:00:00Z'];
const roles = {
	TypeScript: { args: ['--import', 'tsx', 'server/index.ts'], ready: 'DB3 API ready.' },
	Go: { args: ['-role=web'], ready: 'db3 Go Notes ready at' },
	Rust: { args: ['--web'], ready: 'db3 Rust demo ready at' },
};

/** Delivers a signed provider result to the normal Notes HTTP callback. */
async function webhook(origin, secret, id, type, object) {
	const body = Buffer.from(JSON.stringify({ id, object: 'event', type, data: { object } }));
	const timestamp = Math.floor(Date.now() / 1000);
	const signature = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
	const response = await fetch(origin + '/api/notes/billing/webhook', {
		method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
		body, signal: AbortSignal.timeout(12_000),
	});
	assert.equal(response.status, 200, await response.clone().text());
	assert.deepEqual(await response.json(), { received: true });
}

/** Verifies hosted setup, owner isolation and repeatable customer creation after a lost response. */
async function hostedPages(command, stripe, send) {
	await assert.rejects(command({ action: 'portal', owner: 'unregistered-owner', returnUrl }));
	assert.equal(stripe.requests.length, 0);
	const setup = { action: 'card-setup', owner, name: 'Notes Fixture', email: 'fixture@example.test', at: january[0], returnUrl };
	stripe.dropAfter('/v1/customers');
	await assert.rejects(command(setup), /Command failed/);
	assert.equal(stripe.customers.size, 1);
	assert.deepEqual(await command(setup), { url: 'https://checkout.stripe.test/cs_notes_setup_1' });
	assert.deepEqual(await command(setup), { url: 'https://checkout.stripe.test/cs_notes_setup_2' });
	const create = stripe.requests.filter(request => request.path === '/v1/customers');
	assert.equal(create.length, 2);
	assert.deepEqual(create[0], create[1]);
	assert.equal(stripe.customers.size, 1);
	assert.deepEqual(await command({ action: 'portal', owner, returnUrl }), { url: `https://billing.stripe.test/${customer}` });
	assert.equal((await command({ action: 'account', owner, at: january[0] })).hasBilling, false);
	await send('evt_setup_outbound', 'checkout.session.completed', { id: 'cs_notes_setup_2', mode: 'setup', customer, setup_intent: 'seti_notes_outbound' });
	const saved = await command({ action: 'account', owner, at: january[0] });
	assert.equal(saved.hasBilling, true);
	assert.equal(saved.standing.card.last4, '4242');
}

/** Reads the local provider binding from the actual installed invoice table. */
async function hasBinding(admin, schema, table, providerId) {
	const [rows] = await admin.query('SELECT provider_id FROM ??.?? WHERE provider_id=?', [schema, table, providerId]);
	return rows.length === 1;
}

/** Proves the bound draft survives failed writes and provider key expiration without changing the billed amount. */
async function recoverInvoice({ edition, schema, admin, invoke }, command, stripe, close, history) {
	const table = edition.name === 'TypeScript' ? 'billing_charges' : 'db3_billing_invoices';
	await invoke('notes:usage:record', owner, 'january-export', 'export.use', '1', '2027-01-12T00:00:00Z');
	await admin.query(`CREATE TRIGGER ??.refuse_draft_binding BEFORE UPDATE ON ??.?? FOR EACH ROW BEGIN
		IF OLD.provider_id IS NULL AND NEW.provider_id IS NOT NULL THEN
			SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture refused draft binding';
		END IF;
	END`,
		[schema, schema, table]);
	try {
		await assert.rejects(close(january), /Command failed/);
		const unbound = stripe.invoices.get('in_notes_1');
		assert.ok(unbound);
		assert.equal(unbound.lines.length, 0);
		assert.equal(unbound.paidRequests, 0);
		assert.equal(await hasBinding(admin, schema, table, unbound.id), false);
	} finally {
		await admin.query('DROP TRIGGER ??.refuse_draft_binding', [schema]);
	}
	stripe.dropAfter('/v1/invoiceitems');
	await assert.rejects(close(january), /Command failed/);
	const draft = stripe.invoices.get('in_notes_1');
	assert.ok(draft);
	assert.equal(await hasBinding(admin, schema, table, draft.id), true);
	assert.equal(draft.status, 'draft');
	assert.equal(draft.lines.length, 1);
	const issued = await history(january);
	assert.equal(issued.state, 'pending');
	assert.equal(issued.amount, 13);
	await invoke('notes:usage:record', owner, 'january-late-export', 'export.use', '2', '2027-01-22T00:00:00Z');

	stripe.expireKeys();
	const [item] = draft.lines;
	item.amount += 1;
	await assert.rejects(close(january, '2027-02-03T00:00:00Z'), /Stripe draft items do not match/);
	assert.equal(draft.paidRequests, 0);
	assert.equal(draft.lines.length, 1);
	item.amount -= 1;
	stripe.dropAfter(`/v1/invoices/${draft.id}/pay`);
	await assert.rejects(close(january, '2027-02-03T00:00:00Z'), /Command failed/);
	assert.equal(draft.status, 'paid');
	assert.equal(draft.paidRequests, 1);
	assert.equal((await history(january)).state, 'pending');
	stripe.expireKeys();
	assert.deepEqual(await close(january, '2027-02-07T00:00:00Z'), { invoiced: 1, failed: 0, calls: [] });
	const saved = await history(january);
	assert.equal(saved.state, 'paid');
	assert.equal(saved.amount, 13);
	assert.deepEqual(saved.lines, issued.lines);
	assert.deepEqual(draft.lines.map(line => [line.description, line.amount]).sort(), [['Notes export · 1 use', 3], ['Notes workspace fee · 1 month', 10]].sort());
	assert.equal(draft.paidRequests, 1);
	const create = stripe.requests.filter(request => request.method === 'POST' && request.path === '/v1/invoices');
	assert.equal(stripe.invoices.size, 1);
	assert.equal(create.length, 2);
	assert.deepEqual(create[0], create[1]);
	assert.deepEqual(await command({ action: 'account', owner, at: '2027-02-07T00:00:00Z' }).then(result => result.hasBilling), true);
}

/** Checks pending authentication, decline standing and invoices settled at finalization. */
async function paymentOutcomes({ invoke }, command, stripe, close, history, send) {
	await invoke('notes:usage:record', owner, 'february-export', 'export.use', '1', '2027-02-12T00:00:00Z');
	stripe.payment('challenge');
	assert.deepEqual(await close(february), { invoiced: 1, failed: 0, calls: [] });
	const pending = await history(february);
	assert.equal(pending.state, 'pending');
	assert.equal(pending.payUrl, 'https://invoice.stripe.test/in_notes_2');
	stripe.invoices.get('in_notes_2').status = 'paid';
	await send('evt_invoice_checkout_paid', 'invoice.paid', { id: 'in_notes_2', customer, amount_paid: pending.amount });
	assert.equal((await history(february)).state, 'paid');
	assert.equal((await history(february)).payUrl, null);

	await invoke('notes:usage:record', owner, 'march-export', 'export.use', '1', '2027-03-12T00:00:00Z');
	stripe.payment('decline');
	stripe.beforePaymentResponse(() => send('evt_decline_first', 'invoice.payment_failed', {
		id: 'in_notes_3', customer, last_finalization_error: { message: 'fixture card declined' },
	}));
	assert.deepEqual(await close(march), { invoiced: 0, failed: 1, calls: [] });
	const failed = await history(march);
	assert.equal(failed.state, 'failed');
	assert.equal(failed.payUrl, 'https://invoice.stripe.test/in_notes_3');
	const checkedAt = new Date().toISOString();
	const standing = (await command({ action: 'account', owner, at: checkedAt })).standing;
	assert.equal(standing.status, 'past_due');
	assert.ok(new Date(standing.graceEndsAt) > new Date(checkedAt));

	await invoke('notes:usage:record', owner, 'april-export', 'export.use', '1', '2027-04-12T00:00:00Z');
	stripe.payment('settled');
	assert.deepEqual(await close(april), { invoiced: 1, failed: 0, calls: [] });
	assert.equal((await history(april)).state, 'paid');
	assert.equal(stripe.invoices.get('in_notes_4').paidRequests, 0);
}

/** Runs the normal Notes console and web roles using only disposable MariaDB and Stripe fixtures. */
async function exercise(context) {
	const { consoleWith, root, env, edition } = context;
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const secret = 'whsec_fixture_' + randomBytes(18).toString('hex');
	const stripe = await runStripeInvoicingFixture();
	const stripeEnv = { DB3_NOTES_STRIPE_API_KEY: stripe.apiKey, DB3_NOTES_STRIPE_API_ORIGIN: stripe.origin };
	const invoke = consoleWith({ ...stripeEnv, DB3_NOTES_INVOICE_SIMULATION: '', DB3_NOTES_INVOICE_PROVIDER: 'stripe' });
	/** Applies one operation through the edition's installed Notes CLI. */
	const command = input => applyInvoiceCommand(invoke, root, input);
	/** Closes the given calendar month with an explicit operator time. */
	const close = ([start, end], at = end) => command({ action: 'close', start, end, at });
	/** Finds the saved invoice in the owner's history by its UTC period start. */
	const history = async ([start]) => (await command({ action: 'history', owner })).find(invoice => invoice.periodStart.startsWith(start.slice(0, 10)));
	/** Delivers the simulated Stripe notification to this edition's web process. */
	const send = (...args) => webhook(origin, secret, ...args);
	let stop;
	try {
		stop = await start({ ...edition, ...roles[edition.name], env: { ...env, ...stripeEnv,
			APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port), DB3_DEMO_PORT: String(port), DB3_NOTES_STRIPE_WEBHOOK_SECRET: secret } });
		await hostedPages(command, stripe, send);
		await recoverInvoice(context, command, stripe, close, history);
		await paymentOutcomes(context, command, stripe, close, history, send);
		console.log(edition.name + ' Notes passed hosted setup and portal, resumed Stripe invoices, customer authentication and decline');
	} finally {
		try { if (stop) assert.equal((await stop()).code, 0); } finally { await stripe.stop(); }
	}
}

await withNotesBilling(go, rust, context => verifyCompatibilityCase(
	'workflows.stripe-invoices.v1', context.edition.name, () => exercise(context),
));
