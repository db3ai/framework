import { isIPv4 } from 'node:net';
import Stripe from 'stripe';
import { BillingWebhookSignatureError, normalizeStripeSnapshot, type AuthenticatedBillingWebhook, type BillingPackPurchase, type BillingPlanPurchase, type BillingChargeResult, type BillingInvoiceLine, type BillingProvider, type BillingProviderEvent, type BillingRiskContext } from '@db3.ai/app/billing';

/** The parts of the Stripe client this provider uses; a real `Stripe` instance satisfies it. */
export type StripeBillingClient = Pick<Stripe, 'customers' | 'checkout' | 'billingPortal' | 'invoices' | 'invoiceItems' | 'invoicePayments' | 'paymentMethods' | 'setupIntents' | 'charges' | 'coupons' | 'webhooks'>;

export interface StripeBillingProviderOptions {
	/** Defaults to `STRIPE_SECRET_KEY`. */
	readonly secretKey?: string;
	/** Defaults to `STRIPE_WEBHOOK_SECRET`. */
	readonly webhookSecret?: string;
	/** Injected client for tests. */
	readonly client?: StripeBillingClient;
	/** Trusted API origin override. HTTP is available only on loopback. */
	readonly apiOrigin?: string;
}

type InvoiceDraft = Pick<Parameters<BillingProvider['chargeInvoice']>[0], 'providerId' | 'bindDraft'>;
type StripeInvoiceItem = { amount: number; description: string };

/** Creates the Stripe provider for `new App({ billing: { provider } })`. */
export function stripeBillingProvider(options: StripeBillingProviderOptions = {}): StripeBillingProvider {
	return new StripeBillingProvider(options);
}

/**
 * Stripe behind the billing port. Cards are saved with Checkout (3DS when the
 * bank asks), either alone or while buying a credit pack up front. Every charge is a Stripe invoice paid off-session
 * from the default card, so customers get Stripe receipts and a hosted page
 * when a payment needs confirming.
 */
export class StripeBillingProvider implements BillingProvider {
	readonly #client: StripeBillingClient | undefined;
	readonly #secretKey: string | undefined;
	readonly #webhookSecret: string | undefined;
	readonly #stripeConfig: Stripe.StripeConfig | undefined;

	/** Configures a Stripe SDK client, optionally using a caller-owned API origin. */
	constructor(options: StripeBillingProviderOptions = {}) {
		this.#client = options.client;
		this.#secretKey = options.secretKey ?? process.env.STRIPE_SECRET_KEY;
		this.#webhookSecret = options.webhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET;
		this.#stripeConfig = options.apiOrigin ? stripeClientConfig(options.apiOrigin) : undefined;
	}

	/** Creates the authenticated SDK client on first use. */
	get #stripe(): StripeBillingClient {
		if (this.#client) return this.#client;
		if (!this.#secretKey) throw new Error('STRIPE_SECRET_KEY is not set.');
		return (this.#lazy ??= new Stripe(this.#secretKey, this.#stripeConfig));
	}

	#lazy: Stripe | undefined;

	async createCustomer(input: { accountId: string; name: string; email: string; idempotencyKey: string }) {
		const customer = await this.#stripe.customers.create(
			{ name: input.name, email: input.email, metadata: { db3_account_id: input.accountId } },
			{ idempotencyKey: input.idempotencyKey },
		);
		return { customerId: customer.id };
	}

	async cardSetupUrl(input: { customerId: string; returnUrl: string; idempotencyKey: string }) {
		const session = await this.#stripe.checkout.sessions.create({
			mode: 'setup',
			customer: input.customerId,
			payment_method_types: ['card'],
			success_url: input.returnUrl,
			cancel_url: input.returnUrl,
		}, { idempotencyKey: input.idempotencyKey });
		if (!session.url) throw new Error('Stripe returned no setup page.');
		return { url: session.url };
	}

	async packCheckoutUrl(input: { customerId: string; currency: string; amount: number; description: string; purchase: BillingPackPurchase; returnUrl: string; idempotencyKey: string; risk: BillingRiskContext }) {
		return this.#checkout(input, {
			db3_bucket: input.purchase.bucket,
			db3_credits: String(input.purchase.credits),
			...(input.purchase.wallet ? { db3_wallet: input.purchase.wallet } : {}),
		});
	}

	async planCheckoutUrl(input: { customerId: string; currency: string; amount: number; description: string; purchase: BillingPlanPurchase; returnUrl: string; idempotencyKey: string; risk: BillingRiskContext }) {
		return this.#checkout(input, { db3_plan: input.purchase.plan });
	}

	/** One payment-mode Checkout that saves the card and takes promotion codes; `metadata` says what it buys. */
	async #checkout(input: { customerId: string; currency: string; amount: number; description: string; returnUrl: string; idempotencyKey: string; risk: BillingRiskContext }, metadata: Record<string, string>) {
		const session = await this.#stripe.checkout.sessions.create({
			mode: 'payment',
			customer: input.customerId,
			payment_method_types: ['card'],
			line_items: [{ quantity: 1, price_data: { currency: input.currency, unit_amount: input.amount, product_data: { name: input.description } } }],
			allow_promotion_codes: true,
			// Saved for the monthly invoice and later packs, like a card saved in setup mode.
			payment_intent_data: { setup_future_usage: 'off_session' },
			// Every db3 charge is an invoice, so refunds and disputes find it the same way.
			invoice_creation: { enabled: true, invoice_data: { description: input.description, metadata: riskMetadata(input.risk) } },
			metadata,
			success_url: input.returnUrl,
			cancel_url: input.returnUrl,
		}, { idempotencyKey: input.idempotencyKey });
		if (!session.url) throw new Error('Stripe returned no checkout page.');
		return { url: session.url };
	}

	async portalUrl(input: { customerId: string; returnUrl: string }) {
		const session = await this.#stripe.billingPortal.sessions.create({ customer: input.customerId, return_url: input.returnUrl });
		return { url: session.url };
	}

	/** Collects a frozen usage invoice, reusing its provider draft on later attempts. */
	async chargeInvoice(input: Parameters<BillingProvider['chargeInvoice']>[0]) {
		return this.#invoice(input.customerId, input.currency, input.lines.map((line) => ({ amount: line.amount, description: lineText(line) })), input.description, input.idempotencyKey, input.risk, input);
	}

	/** Charges one saved pack and uses the same draft checkpoint as metered invoices. */
	async chargeOnce(input: Parameters<BillingProvider['chargeOnce']>[0]) {
		return this.#invoice(input.customerId, input.currency, [{ amount: input.amount, description: input.description }], input.description, input.idempotencyKey, input.risk, input);
	}

	/** Verifies the Stripe signature and maps the snapshot using the configured Stripe client. */
	async parseWebhook(rawBody: Buffer, signature: string): Promise<BillingProviderEvent> {
		return this.authenticateWebhook(rawBody, signature).resolve();
	}

	/** Returns the authenticated event ID before retrieving or updating any Stripe objects. */
	authenticateWebhook(rawBody: Buffer, signature: string): AuthenticatedBillingWebhook {
		if (!this.#webhookSecret) throw new Error('STRIPE_WEBHOOK_SECRET is not set.');
		let event: Stripe.Event;
		try {
			// Checking a signature needs only the webhook secret, not an API key.
			event = (this.#client?.webhooks ?? Stripe.webhooks).constructEvent(rawBody, signature, this.#webhookSecret);
		} catch (error) {
			throw new BillingWebhookSignatureError(error instanceof Error ? error.message : undefined);
		}
		return {
			eventId: event.id,
			/** Resolves the event only when billing needs a new receipt. */
			resolve: () => this.#normalizeWebhook(event),
		};
	}

	/** Resolves Stripe snapshot fields and preserves full payment-mode Checkout support. */
	async #normalizeWebhook(event: Stripe.Event): Promise<BillingProviderEvent> {
		return normalizeStripeSnapshot(event, {
			/** Looks up the card used in a completed setup intent. */
			setupIntent: id => this.#stripe.setupIntents.retrieve(id),
			/** Reads the provider-verified card details. */
			paymentMethod: id => this.#stripe.paymentMethods.retrieve(id),
			/** Saves the default card with the setup intent's idempotency key. */
			setDefaultCard: (customer, method, idempotencyKey) => this.#stripe.customers.update(customer, { invoice_settings: { default_payment_method: method } }, { idempotencyKey }),
			/** Finds the charge named on a reversal notice. */
			charge: id => this.#stripe.charges.retrieve(id),
			/** Lists payments matching the charge's PaymentIntent. */
			invoicePayments: intent => this.#stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: intent }, limit: 1 }),
			/** Resolves the Checkout details used to credit the purchased pack. */
			checkoutSession: id => this.#stripe.checkout.sessions.retrieve(id, { expand: ['payment_intent', 'discounts.coupon', 'discounts.promotion_code'] }),
			/** Resolves the bonus configured on an unexpanded coupon. */
			coupon: id => this.#stripe.coupons.retrieve(id),
		});
	}

	/** Binds a draft before attaching lines, then pays only that invoice off-session. */
	async #invoice(customerId: string, currency: string, items: StripeInvoiceItem[], description: string, key: string, risk: BillingRiskContext, draft?: InvoiceDraft): Promise<BillingChargeResult> {
		if (items.length === 0 || items.length > 250) throw new Error('Invalid Stripe invoice inputs.');
		const stripe = this.#stripe;
		let invoice = draft?.providerId ? await stripe.invoices.retrieve(draft.providerId) : await stripe.invoices.create({
			customer: customerId, currency, description, collection_method: 'charge_automatically',
			auto_advance: false, pending_invoice_items_behavior: 'exclude', metadata: riskMetadata(risk),
		}, { idempotencyKey: `${key}:create` });
		if (!invoice.id || !invoice.customer || id(invoice.customer) !== customerId || invoice.currency !== currency
			|| (draft?.providerId ? invoice.id !== draft.providerId : invoice.status !== 'draft')) {
			throw new Error('Stripe invoice does not match the saved customer or currency.');
		}
		const providerId = invoice.id;
		if (!draft?.providerId) await draft?.bindDraft?.(providerId);
		if (invoice.status === 'draft') {
			const attached = draft?.providerId ? await this.#attachedInvoiceItems(providerId, currency, items) : new Set<number>();
			for (const [index, item] of items.entries()) {
				if (attached.has(index)) continue;
				await stripe.invoiceItems.create({ customer: customerId, invoice: providerId, currency, amount: item.amount,
					description: item.description, metadata: { db3_line_index: String(index) } }, { idempotencyKey: `${key}:item:${index}` });
			}
			invoice = await stripe.invoices.finalizeInvoice(providerId, {}, { idempotencyKey: `${key}:finalize` });
			if (invoice.id !== providerId) throw new Error('Stripe changed the saved invoice reference.');
		}
		const hosted = invoice.hosted_invoice_url;
		if (invoice.status === 'paid') return { providerId, status: 'paid' };
		if (invoice.status === 'void' || invoice.status === 'uncollectible') return { providerId, status: 'failed', ...(hosted ? { payUrl: hosted } : {}) };
		if (invoice.status !== 'open') throw new Error('Stripe returned an unexpected invoice status.');
		try {
			const paid = await stripe.invoices.pay(providerId, { off_session: true }, { idempotencyKey: `${key}:pay` });
			if (paid.id !== providerId || (paid.status !== 'paid' && paid.status !== 'open')) throw new Error('Stripe returned an unexpected invoice payment.');
			const payUrl = paid.hosted_invoice_url ?? hosted;
			return paid.status === 'paid' ? { providerId, status: 'paid' } : { providerId, status: 'pending', ...(payUrl ? { payUrl } : {}) };
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code === 'invoice_payment_intent_requires_action') return { providerId, status: 'pending', ...(hosted ? { payUrl: hosted } : {}) };
			if ((error as { type?: string }).type === 'StripeCardError') return { providerId, status: 'failed', ...(hosted ? { payUrl: hosted } : {}) };
			throw error;
		}
	}

	/** Verifies and skips line items already attached to a bound draft, even after idempotency keys expire. */
	async #attachedInvoiceItems(invoice: string, currency: string, items: readonly StripeInvoiceItem[]): Promise<Set<number>> {
		const seen = new Set<number>();
		let startingAfter: string | undefined;
		for (;;) {
			const page = await this.#stripe.invoiceItems.list({ invoice, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
			for (const remote of page.data) {
				const index = remote.metadata?.db3_line_index;
				const number = Number(index);
				const item = typeof index === 'string' && /^\d+$/.test(index) && Number.isSafeInteger(number) ? items[number] : undefined;
				if (!item || seen.has(number) || remote.currency !== currency || remote.amount !== item.amount || remote.description !== item.description) {
					throw new Error('Stripe draft items do not match the saved invoice.');
				}
				seen.add(number);
			}
			if (!page.has_more) return seen;
			const cursor = page.data.at(-1)?.id;
			if (!cursor || cursor === startingAfter) throw new Error('Stripe returned an invalid invoice item cursor.');
			startingAfter = cursor;
		}
	}

}

/** Constrains the optional SDK endpoint to an HTTPS origin or the local HTTP fixture. */
function stripeClientConfig(input: string): Stripe.StripeConfig {
	const url = new URL(input);
	const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || isIPv4(url.hostname) && url.hostname.startsWith('127.');
	if (url.username || url.password || url.href !== url.origin + '/' || !(url.protocol === 'https:' || url.protocol === 'http:' && loopback)) {
		throw new Error('Provide an HTTPS Stripe API origin or HTTP loopback origin.');
	}
	return { host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || (url.protocol === 'https:' ? 443 : 80),
		protocol: url.protocol === 'https:' ? 'https' : 'http', maxNetworkRetries: 0, timeout: 5_000 };
}

function id(value: string | { id: string }): string {
	return typeof value === 'string' ? value : value.id;
}

function riskMetadata(risk: BillingRiskContext): Record<string, string> {
	return {
		db3_account_id: risk.accountId,
		db3_account_created_at: risk.accountCreatedAt.toISOString(),
		...(risk.ipAddress ? { db3_ip_address: risk.ipAddress } : {}),
	};
}

function lineText(line: BillingInvoiceLine): string {
	return `${line.label} · ${line.quantity} ${line.unit}${line.quantity === 1 ? '' : 's'}`;
}
