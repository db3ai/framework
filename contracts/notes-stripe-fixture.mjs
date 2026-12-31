import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import Stripe from 'stripe';

/** Serves the Stripe objects used by the signed Notes events and records the exact API requests. */
export async function runNotesStripeFixture(customers) {
	const apiKey = 'sk_test_fixture_' + randomBytes(16).toString('hex');
	const calls = [];
	const defaults = new Map();
	const idempotent = new Map();
	const cards = {
		pm_notes_setup: { brand: 'visa', last4: '4444', fingerprint: 'fp_notes_setup', country: 'GB', exp_month: 12, exp_year: 2050 },
		pm_notes_replacement: { brand: 'mastercard', last4: '1234', fingerprint: null, country: null, exp_month: 1, exp_year: 2051 },
	};
	const invoices = {
		pi_notes_refund: 'in_notes_early', pi_notes_dispute: 'in_notes_retry', pi_notes_warning: 'in_notes_warning',
	};
	const charges = {
		ch_notes_dispute: { customer: { id: customers.owner }, payment_intent: { id: 'pi_notes_dispute' } },
		ch_notes_warning: { customer: customers.other, payment_intent: 'pi_notes_warning' },
	};
	let failingPath;
	let assertion;
	const server = createServer((request, response) => {
		handle(request, response).catch(error => {
			assertion ??= error;
			response.writeHead(500).end();
		});
	});

	/** Enforces the provider's headers, form encoding and reference lookups. */
	async function handle(request, response) {
		const url = new URL(request.url, 'http://127.0.0.1');
		assert.equal(request.headers.authorization, 'Bearer ' + apiKey);
		assert.equal(request.headers['stripe-version'], Stripe.API_VERSION);
		const path = decodeURIComponent(url.pathname);
		const call = { method: request.method, path };
		calls.push(call);
		if (failingPath === path) {
			failingPath = undefined;
			return json(response, 503, { error: { message: 'synthetic Stripe unavailable' } });
		}
		if (path === '/v1/setup_intents/seti_notes_card' && request.method === 'GET') {
			return json(response, 200, { id: 'seti_notes_card', payment_method: { id: 'pm_notes_setup' } });
		}
		if (path.startsWith('/v1/payment_methods/') && request.method === 'GET') {
			const id = path.slice('/v1/payment_methods/'.length);
			assert.ok(Object.hasOwn(cards, id), id);
			return json(response, 200, { id, card: cards[id], billing_details: { address: { line1: 'fixture private address' } } });
		}
		if (path.startsWith('/v1/customers/') && request.method === 'POST') {
			const customer = path.slice('/v1/customers/'.length);
			assert.equal(customer, customers.card);
			assert.match(request.headers['content-type'], /^application\/x-www-form-urlencoded\b/);
			const body = [];
			for await (const chunk of request) body.push(chunk);
			call.form = Object.fromEntries(new URLSearchParams(Buffer.concat(body).toString()));
			assert.deepEqual(call.form, { 'invoice_settings[default_payment_method]': 'pm_notes_setup' });
			call.key = request.headers['idempotency-key'];
			assert.match(call.key, /^db3:setup:[0-9a-f]{64}$/);
			if (!idempotent.has(call.key)) {
				defaults.set(customer, call.form['invoice_settings[default_payment_method]']);
				idempotent.set(call.key, customer);
			}
			return json(response, 200, { id: customer });
		}
		if (path.startsWith('/v1/charges/') && request.method === 'GET') {
			const id = path.slice('/v1/charges/'.length);
			assert.ok(Object.hasOwn(charges, id), id);
			return json(response, 200, { id, ...charges[id] });
		}
		if (path === '/v1/invoice_payments' && request.method === 'GET') {
			const intent = url.searchParams.get('payment[payment_intent]');
			assert.deepEqual(Object.fromEntries(url.searchParams), { 'payment[type]': 'payment_intent', 'payment[payment_intent]': intent, limit: '1' });
			assert.ok(intent === 'pi_notes_unlinked' || Object.hasOwn(invoices, intent), intent);
			call.intent = intent;
			return json(response, 200, { object: 'list', data: intent === 'pi_notes_unlinked' ? [] : [{ invoice: { id: invoices[intent] } }] });
		}
		assert.fail('Unexpected simulated Stripe request ' + request.method + ' ' + path);
	}

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		apiKey, origin: 'http://127.0.0.1:' + server.address().port, calls, defaults, idempotent,
		/** Fails the next provider request matching one path. */
		failOnce(path) { failingPath = path; },
		/** Verifies the requests and closes only this fixture's own listener and connections. */
		async stop() {
			const closed = new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
			server.closeAllConnections();
			await closed;
			if (assertion) throw assertion;
		},
	};
}

/** Sends a simulated Stripe API response without sharing credentials or client configuration. */
function json(response, status, content) {
	response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(content));
}
