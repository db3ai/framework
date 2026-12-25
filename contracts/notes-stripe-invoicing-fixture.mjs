import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import Stripe from 'stripe';

/** Serves a Stripe API with durable remote state, expiring request keys and controllable failures. */
export async function runStripeInvoicingFixture() {
	const apiKey = 'sk_test_fixture_' + randomBytes(16).toString('hex');
	const requests = [];
	const customers = new Map();
	const invoices = new Map();
	const checkouts = new Map();
	const idempotency = new Map();
	let sessionCount = 0;
	let nextPayment = 'paid';
	let beforePayResponse;
	let droppedPath;
	let error;
	const server = createServer((request, response) => {
		handle(request, response).catch(cause => {
			error ??= cause;
			response.writeHead(500).end();
		});
	});

	/** Checks the authenticated request and simulates Stripe applying it before any lost response. */
	async function handle(request, response) {
		assert.ok(request.headers.authorization === 'Bearer ' + apiKey, 'unexpected fixture authorization');
		assert.equal(request.headers['stripe-version'], Stripe.API_VERSION);
		const url = new URL(request.url, 'http://127.0.0.1');
		const path = decodeURIComponent(url.pathname);
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const params = Object.fromEntries(request.method === 'GET' ? url.searchParams : new URLSearchParams(Buffer.concat(chunks).toString()));
		const key = request.headers['idempotency-key'];
		requests.push({ method: request.method, path, params, key });
		const cacheKey = key && request.method === 'POST' ? `${path}:${key}` : undefined;
		let result = cacheKey && idempotency.get(cacheKey);
		if (result) {
			assert.deepEqual(result.params, params);
		} else {
			result = { params, ...route(request.method, path, params, key) };
			if (cacheKey) idempotency.set(cacheKey, result);
		}
		if (droppedPath === path) {
			droppedPath = undefined;
			response.writeHead(503, { 'content-type': 'application/json', 'stripe-should-retry': 'false' })
				.end(JSON.stringify({ error: { type: 'api_error', message: 'fixture gateway lost the provider response' } }));
			return;
		}
		if (beforePayResponse && path.endsWith('/pay')) {
			const notify = beforePayResponse;
			beforePayResponse = undefined;
			await notify();
		}
		response.writeHead(result.status ?? 200, { 'content-type': 'application/json', 'request-id': 'req_notes_fixture' }).end(JSON.stringify(result.body));
	}

	/** Applies one Stripe API operation and returns the snapshot visible to the real clients. */
	function route(method, path, params, key) {
		if (method === 'POST' && path === '/v1/customers') {
			assert.equal(key, `customer:${params['metadata[db3_account_id]']}`);
			assert.match(params['metadata[db3_account_id]'], /^[0-9A-HJKMNP-TV-Z]{26}$/);
			assert.ok(params.name && params.email.endsWith('@example.test'));
			const id = `cus_notes_${customers.size + 1}`;
			customers.set(id, { ...params, id });
			return { body: { id } };
		}
		if (method === 'POST' && path === '/v1/checkout/sessions') {
			if (params.mode === 'payment') return createCheckout(params, key);
			assert.equal(params.mode, 'setup');
			assert.equal(params['payment_method_types[0]'], 'card');
			assert.equal(params.success_url, params.cancel_url);
			const customer = customers.get(params.customer);
			assert.ok(customer);
			assert.ok(key?.startsWith(`card-setup:${customer['metadata[db3_account_id]']}:`));
			const id = `cs_notes_setup_${++sessionCount}`;
			return { body: { id, url: `https://checkout.stripe.test/${id}` } };
		}
		if (method === 'GET' && path.startsWith('/v1/checkout/sessions/')) {
			const checkout = checkouts.get(path.split('/').at(-1));
			assert.ok(checkout);
			assert.deepEqual(params, { 'expand[0]': 'payment_intent', 'expand[1]': 'discounts.coupon', 'expand[2]': 'discounts.promotion_code' });
			return { body: checkout };
		}
		if (method === 'GET' && path === '/v1/coupons/coupon_notes_bonus') {
			return { body: { id: 'coupon_notes_bonus', metadata: { db3_credits: '5' } } };
		}
		if (method === 'GET' && path === '/v1/invoice_payments') {
			assert.equal(params['payment[type]'], 'payment_intent');
			assert.equal(params.limit, '1');
			const intent = params['payment[payment_intent]'];
			const checkout = [...checkouts.values()].find(entry => entry.payment_intent?.id === intent);
			const invoice = checkout?.invoice ?? invoices.get(intent.replace(/^pi_/, ''))?.id;
			assert.ok(invoice);
			return { body: { object: 'list', data: [{ invoice }] } };
		}
		if (method === 'GET' && path.startsWith('/v1/charges/ch_notes_pack_')) {
			const pack = checkouts.get('cs_notes_pack_' + path.split('_').at(-1));
			assert.ok(pack?.invoice);
			return { body: { customer: pack.customer, payment_intent: pack.payment_intent.id } };
		}
		if (method === 'GET' && path.startsWith('/v1/charges/ch_in_notes_')) {
			const invoice = invoices.get(path.split('/').at(-1).slice(3));
			assert.ok(invoice && invoice.status === 'paid');
			return { body: { customer: invoice.customer, payment_intent: 'pi_' + invoice.id } };
		}
		if (method === 'POST' && path === '/v1/billing_portal/sessions') {
			assert.ok(customers.has(params.customer));
			assert.equal(params.return_url, 'https://notes.example.test/billing');
			return { body: { url: `https://billing.stripe.test/${params.customer}` } };
		}
		if (method === 'GET' && path === '/v1/setup_intents/seti_notes_outbound') {
			return { body: { id: 'seti_notes_outbound', payment_method: 'pm_notes_outbound' } };
		}
		if (method === 'GET' && path === '/v1/payment_methods/pm_notes_outbound') {
			return { body: { id: 'pm_notes_outbound', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2050, country: 'GB' } } };
		}
		if (method === 'GET' && path === '/v1/payment_methods/pm_notes_pack') {
			return { body: { id: 'pm_notes_pack', card: { brand: 'visa', last4: '1111', exp_month: 11, exp_year: 2051, country: 'GB', fingerprint: 'fp_notes_pack' } } };
		}
		if (method === 'POST' && path.startsWith('/v1/customers/')) {
			const customer = customers.get(path.split('/').at(-1));
			assert.ok(customer);
			assert.ok(['pm_notes_outbound', 'pm_notes_pack'].includes(params['invoice_settings[default_payment_method]']));
			customer.defaultCard = params['invoice_settings[default_payment_method]'];
			return { body: { id: customer.id } };
		}
		if (method === 'POST' && path === '/v1/invoices') {
			assert.equal(customers.get(params.customer)?.defaultCard, 'pm_notes_outbound');
			assert.equal(params.currency, 'usd');
			assert.equal(params.collection_method, 'charge_automatically');
			assert.equal(params.auto_advance, 'false');
			assert.equal(params.pending_invoice_items_behavior, 'exclude');
			assert.equal(params['metadata[db3_account_id]'], customers.get(params.customer)['metadata[db3_account_id]']);
			assert.match(params['metadata[db3_account_created_at]'], /^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/);
			const pack = params.description === 'Notes AI credits: 20';
			if (pack) {
				assert.match(key, /^credits:(?:auto:)?[a-zA-Z0-9-]{20,64}:create$/);
			} else {
				assert.match(params.description, /^Usage for \d{4}-\d{2}$/);
				assert.equal(key, `invoice:${params['metadata[db3_account_id]']}:${params.description.slice(-7)}:create`);
			}
			const id = `in_notes_${invoices.size + 1}`;
			const invoice = { id, status: 'draft', customer: params.customer, currency: params.currency, payment: nextPayment,
				hosted_invoice_url: null, lines: [], key: key.slice(0, -7), paidRequests: 0, pack };
			invoices.set(id, invoice);
			return { body: invoiceSnapshot(invoice) };
		}
		if (path === '/v1/invoiceitems') {
			const invoice = invoices.get(params.invoice);
			assert.ok(invoice);
			if (method === 'GET') {
				assert.equal(params.limit, '100');
				return { body: { object: 'list', data: invoice.lines, has_more: false } };
			}
			assert.equal(invoice.status, 'draft');
			assert.equal(params.customer, invoice.customer);
			assert.equal(params.currency, invoice.currency);
			assert.equal(key, `${invoice.key}:item:${params['metadata[db3_line_index]']}`);
			if (invoice.pack) {
				assert.equal(params.amount, '100');
				assert.equal(params.description, 'Notes AI credits: 20');
			}
			const item = { id: `ii_${invoice.id}_${invoice.lines.length}`, amount: Number(params.amount), currency: params.currency,
				description: params.description, metadata: { db3_line_index: params['metadata[db3_line_index]'] } };
			invoice.lines.push(item);
			return { body: item };
		}
		const [, invoiceId, action] = /^\/v1\/invoices\/([^/]+)(?:\/(finalize|pay))?$/.exec(path) ?? [];
		const invoice = invoices.get(invoiceId);
		assert.ok(invoice, 'unexpected Stripe route ' + method + ' ' + path);
		if (method === 'GET' && !action) return { body: invoiceSnapshot(invoice) };
		assert.equal(method, 'POST');
		assert.equal(key, `${invoice.key}:${action}`);
		if (action === 'finalize') {
			assert.equal(invoice.status, 'draft');
			invoice.status = invoice.payment === 'settled' ? 'paid' : 'open';
			invoice.hosted_invoice_url = `https://invoice.stripe.test/${invoice.id}`;
			return { body: invoiceSnapshot(invoice) };
		}
		assert.equal(action, 'pay');
		assert.equal(invoice.status, 'open');
		assert.equal(params.off_session, 'true');
		invoice.paidRequests++;
		if (invoice.payment === 'challenge' || invoice.payment === 'decline') {
			return { status: 402, body: { error: { type: 'card_error', message: 'synthetic card payment outcome',
				code: invoice.payment === 'challenge' ? 'invoice_payment_intent_requires_action' : 'card_declined' } } };
		}
		invoice.status = 'paid';
		return { body: invoiceSnapshot(invoice) };
	}

	/** Freezes the server-created purchase metadata and amount into a fixture Checkout Session. */
	function createCheckout(params, key) {
		const customer = customers.get(params.customer);
		const plan = params['metadata[db3_plan]'];
		const kind = plan ? 'plan' : 'pack';
		assert.ok(customer);
		assert.ok(key?.startsWith(`${kind}-checkout:${customer['metadata[db3_account_id]']}:`));
		assert.equal(params['payment_method_types[0]'], 'card');
		assert.equal(params['line_items[0][quantity]'], '1');
		assert.equal(params['line_items[0][price_data][currency]'], 'usd');
		assert.equal(params['line_items[0][price_data][unit_amount]'], plan ? '1344' : '100');
		assert.equal(params['line_items[0][price_data][product_data][name]'], plan ? 'Notes Pro: first month' : 'Notes AI credits: 20');
		assert.equal(params.allow_promotion_codes, 'true');
		assert.equal(params['payment_intent_data[setup_future_usage]'], 'off_session');
		assert.equal(params['invoice_creation[enabled]'], 'true');
		assert.equal(params['invoice_creation[invoice_data][metadata][db3_account_id]'], customer['metadata[db3_account_id]']);
		assert.equal(params.success_url, params.cancel_url);
		const id = `cs_notes_${kind}_${checkouts.size + 1}`;
		const metadata = Object.fromEntries(Object.entries(params).filter(([name]) => name.startsWith('metadata[')).map(([name, value]) => [name.slice(9, -1), value]));
		if (plan) {
			assert.equal(metadata.db3_plan, 'notes-pro');
			assert.equal(metadata.db3_bucket, undefined);
			assert.equal(metadata.db3_credits, undefined);
		} else {
			assert.equal(metadata.db3_bucket, 'ai');
			assert.equal(metadata.db3_credits, '20');
		}
		const url = `https://checkout.stripe.test/${id}`;
		checkouts.set(id, { id, url, mode: 'payment', status: 'open', payment_status: 'unpaid', amount_total: plan ? 1344 : 100,
			customer: params.customer, currency: 'usd', metadata });
		return { body: { id, url } };
	}

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		apiKey, origin: 'http://127.0.0.1:' + server.address().port, requests, customers, invoices, checkouts,
		/** Completes the saved Checkout with a paid card or a 100 percent coupon. */
		completeCheckout(id, { free = false, bonus = true } = {}) {
			const checkout = checkouts.get(id);
			assert.ok(checkout);
			const purchase = id.slice(3);
			Object.assign(checkout, { status: 'complete', payment_status: free ? 'no_payment_required' : 'paid', amount_total: free ? 0 : checkout.amount_total / 2,
				invoice: free ? null : 'in_' + purchase, payment_intent: free ? null : { id: 'pi_' + purchase, payment_method: { id: 'pm_notes_pack' } },
				discounts: bonus ? (free ? [{ promotion_code: { id: 'promo_free', promotion: { coupon: { id: 'coupon_free', metadata: { db3_credits: '5' } } } } }]
					: [{ coupon: 'coupon_notes_bonus' }]) : [] });
			return { ...checkout };
		},
		/** Expires Stripe v1's request keys while keeping all remote objects. */
		expireKeys() { idempotency.clear(); },
		/** Simulates an intermediary losing the response after the matching provider write applied. */
		dropAfter(path) { droppedPath = path; },
		/** Sets the payment outcome for the next invoice. */
		payment(mode) { nextPayment = mode; },
		/** Delivers a provider notification before returning the next off-session payment response. */
		beforePaymentResponse(notify) { beforePayResponse = notify; },
		/** Stops the owned listener and reports any request assertion failure. */
		async stop() {
			const closed = new Promise((accept, reject) => server.close(cause => cause ? reject(cause) : accept()));
			server.closeAllConnections();
			await closed;
			if (error) throw error;
		},
	};
}

/** Returns a detached API snapshot since Stripe caches the result of each idempotent write. */
function invoiceSnapshot(invoice) {
	const { id, status, customer, currency, hosted_invoice_url } = invoice;
	return { id, status, customer, currency, hosted_invoice_url };
}
