import type { BillingInvoiceLine } from './BillingUsage';

/** Card details the provider reports once a card is saved. Never the number. */
export interface BillingCard {
	readonly brand: string;
	readonly last4: string;
	/** Same value for the same card number across customers; used for one-trial-per-card and fraud checks. */
	readonly fingerprint: string;
	readonly country: string | null;
	readonly expMonth: number;
	readonly expYear: number;
}

/** Context sent with every payment so the provider's fraud rules can use it. */
export interface BillingRiskContext {
	readonly accountId: string;
	readonly accountCreatedAt: Date;
	readonly ipAddress?: string;
}

export type BillingChargeStatus = 'paid' | 'pending' | 'failed';

export interface BillingChargeResult {
	readonly providerId: string;
	readonly status: BillingChargeStatus;
	/** Page where the customer can pay or confirm (3DS) when not paid. */
	readonly payUrl?: string;
}

/** What a pack checkout buys; the provider stores it with the checkout and returns it when paid. */
export interface BillingPackPurchase {
	readonly bucket: string;
	readonly wallet: string | null;
	readonly credits: number;
}

/** What a plan checkout buys: the plan's first month, paid up front. */
export interface BillingPlanPurchase {
	readonly plan: string;
}

/** What a checkout bought: a credit pack, or a plan's first month. */
export type BillingCheckoutPurchase = BillingPackPurchase | BillingPlanPurchase;

/**
 * Provider events the billing service acts on, already verified and mapped from
 * the provider's own event types. `eventId` is unique per provider event.
 */
export type BillingProviderEvent = { readonly eventId: string; readonly customerId: string } & (
	| { readonly type: 'card.saved'; readonly card: BillingCard }
	| { readonly type: 'card.removed' }
	| {
		/** A pack or plan checkout was paid: the card it used is saved, then the credits arrive or the plan starts. */
		readonly type: 'checkout.paid';
		readonly checkoutId: string;
		/** The provider charge (invoice) refunds and disputes later name. */
		readonly providerId: string;
		/** Minor units paid, after any promotion code. */
		readonly amount: number;
		/** Null when a promotion code made it free, so no card was taken. */
		readonly card: BillingCard | null;
		readonly purchase: BillingCheckoutPurchase;
		/** Credits the promotion code's coupon adds on top (`db3_credits` metadata in Stripe). */
		readonly bonusCredits: number;
	}
	| { readonly type: 'charge.paid'; readonly providerId: string; readonly amount: number }
	| { readonly type: 'charge.failed'; readonly providerId: string; readonly reason: string }
	| { readonly type: 'charge.refunded'; readonly providerId: string; readonly amount: number }
	| { readonly type: 'charge.disputed'; readonly providerId: string; readonly amount: number }
	| { readonly type: 'charge.fraud_warning'; readonly providerId: string }
	| { readonly type: 'ignored'; readonly providerType: string }
);

/** A verified event ID with provider lookups deferred until a receipt is needed. */
export interface AuthenticatedBillingWebhook {
	readonly eventId: string;
	resolve(): BillingProviderEvent | Promise<BillingProviderEvent>;
}

/** Authenticates raw delivery bytes and maps an event before any billing transaction starts. */
export type BillingWebhookVerifier = ((rawBody: Buffer, signature: string) => BillingProviderEvent | Promise<BillingProviderEvent>) & {
	/** Authenticates the ID while deferring provider object lookups on redelivery. */
	readonly authenticate?: (rawBody: Buffer, signature: string) => AuthenticatedBillingWebhook;
};

/**
 * The only code that talks to a payment provider. `@db3.ai/billing-stripe`
 * implements it; tests use a fake. Every write takes an idempotency key, and the
 * billing service never calls it inside a database transaction.
 */
export interface BillingProvider {
	/** Optionally separates signature verification from lookups for reusable webhook receipts. */
	authenticateWebhook?(rawBody: Buffer, signature: string): AuthenticatedBillingWebhook;
	createCustomer(input: { accountId: string; name: string; email: string; idempotencyKey: string }): Promise<{ customerId: string }>;
	/** Hosted page that saves a card with 3DS and no charge. */
	cardSetupUrl(input: { customerId: string; returnUrl: string; idempotencyKey: string }): Promise<{ url: string }>;
	/**
	 * Hosted page that charges a credit pack once, saves the card for later charges and accepts
	 * promotion codes. The result arrives as a `checkout.paid` event.
	 */
	packCheckoutUrl(input: {
		customerId: string;
		currency: string;
		amount: number;
		description: string;
		purchase: BillingPackPurchase;
		returnUrl: string;
		idempotencyKey: string;
		risk: BillingRiskContext;
	}): Promise<{ url: string }>;
	/**
	 * Hosted page that charges a plan's first month once, saves the card for the monthly invoice
	 * and accepts promotion codes (a 100% code takes no card). The result arrives as a
	 * `checkout.paid` event whose purchase names the plan.
	 */
	planCheckoutUrl(input: {
		customerId: string;
		currency: string;
		amount: number;
		description: string;
		purchase: BillingPlanPurchase;
		returnUrl: string;
		idempotencyKey: string;
		risk: BillingRiskContext;
	}): Promise<{ url: string }>;
	/** Hosted page where the customer manages saved cards and sees invoices. */
	portalUrl(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
	/** Creates, finalizes and charges one invoice to the default saved card. */
	chargeInvoice(input: {
		customerId: string;
		currency: string;
		lines: readonly BillingInvoiceLine[];
		description: string;
		idempotencyKey: string;
		risk: BillingRiskContext;
		/** The saved provider reference when a draft or pending payment is resumed. */
		providerId?: string;
		/** Saves a new provider draft before the adapter attaches lines or requests payment. */
		bindDraft?: (providerId: string) => Promise<void>;
	}): Promise<BillingChargeResult>;
	/** Charges the saved card once, for a credit pack or other one-time purchase. */
	chargeOnce(input: {
		customerId: string;
		currency: string;
		amount: number;
		description: string;
		idempotencyKey: string;
		risk: BillingRiskContext;
		/** The provider draft already bound to this purchase, if any. */
		providerId?: string;
		/** Saves a new draft before the adapter attaches the item or requests payment. */
		bindDraft?: (providerId: string) => Promise<void>;
	}): Promise<BillingChargeResult>;
	/**
	 * Verifies the signature and maps the payload; throws `BillingWebhookSignatureError` on a bad signature. May
	 * read from the provider to resolve ids (a charge's invoice, a saved card).
	 */
	parseWebhook(rawBody: Buffer, signature: string): Promise<BillingProviderEvent>;
}
