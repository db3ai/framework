import { isIPv4 } from 'node:net';
import { BillingWebhookProviderError } from '../BillingErrors';
import type { StripeWebhookLookups } from './normalizeStripeSnapshot';

const stripeVersion = '2026-08-26.dahlia';
const maxResponse = 1 << 20;

/** Creates the Stripe calls for signed events, without requiring the full Stripe SDK. */
export function stripeWebhookLookups(key: string, origin: string = 'https://api.stripe.com'): StripeWebhookLookups {
	if (!key || key.trim() !== key) throw new Error('Provide a nonempty Stripe API key.');
	const endpoint = new URL(origin);
	const loopback = endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]' || isIPv4(endpoint.hostname) && endpoint.hostname.startsWith('127.');
	if (endpoint.username || endpoint.password || endpoint.href !== endpoint.origin + '/'
		|| !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && loopback)) {
		throw new Error('Provide an HTTPS Stripe API origin or HTTP loopback origin.');
	}
	/** Makes a bounded request, preserving the credential only for the configured origin. */
	async function request(path: string, params?: URLSearchParams, idempotencyKey?: string): Promise<unknown> {
		const url = new URL('/v1/' + path, endpoint);
		if (params && !idempotencyKey) url.search = params.toString();
		try {
			const response = await fetch(url, {
				method: idempotencyKey ? 'POST' : 'GET',
				headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': stripeVersion, ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
				...(idempotencyKey ? { body: params } : {}), signal: AbortSignal.timeout(5_000), redirect: 'error',
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new BillingWebhookProviderError();
			}
			return await readResponse(response.body);
		} catch {
			throw new BillingWebhookProviderError();
		}
	}
	return {
		/** Resolves the payment method on a completed setup intent. */
		setupIntent: id => request('setup_intents/' + encodeURIComponent(id)),
		/** Loads the display card and its provider identity. */
		paymentMethod: id => request('payment_methods/' + encodeURIComponent(id)),
		/** Sets the default card with the setup intent's idempotency key. */
		setDefaultCard: (customer, method, key) => request('customers/' + encodeURIComponent(customer), new URLSearchParams({ 'invoice_settings[default_payment_method]': method }), key),
		/** Resolves the charge named in a dispute or warning. */
		charge: id => request('charges/' + encodeURIComponent(id)),
		/** Looks for the invoice payment made by the charge's PaymentIntent. */
		invoicePayments: intent => request('invoice_payments', new URLSearchParams({ 'payment[type]': 'payment_intent', 'payment[payment_intent]': intent, limit: '1' })),
		/** Resolves the paid Checkout Session and any card and discount references. */
		checkoutSession: id => request('checkout/sessions/' + encodeURIComponent(id), new URLSearchParams({
			'expand[0]': 'payment_intent', 'expand[1]': 'discounts.coupon', 'expand[2]': 'discounts.promotion_code',
		})),
		/** Resolves bonus metadata on an unexpanded coupon. */
		coupon: id => request('coupons/' + encodeURIComponent(id)),
	};
}

/** Decodes a limited response body and releases its reader on every exit. */
async function readResponse(body: ReadableStream<Uint8Array>): Promise<unknown> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown;
			length += value.byteLength;
			if (length > maxResponse) {
				await reader.cancel();
				throw new BillingWebhookProviderError();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}
