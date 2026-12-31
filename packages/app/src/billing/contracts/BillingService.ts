import type { BillingCard, BillingWebhookVerifier } from './BillingProvider';
import type { BillingInvoiceLine, BillingPeriod } from './BillingUsage';
import type { CreditsService } from './CreditsService';

/**
 * - `none`: no saved card yet.
 * - `active`: a card is saved and nothing is overdue.
 * - `past_due`: an invoice failed; paid work keeps running until the grace period ends.
 * - `suspended`: grace ended, or a dispute or fraud warning arrived; paid work stops.
 */
export type BillingAccountStatus = 'none' | 'active' | 'past_due' | 'suspended';

/** What an app shows about one billed owner, for example a Cloud organization. */
export interface BillingAccountSummary {
	readonly ownerId: string;
	readonly status: BillingAccountStatus;
	readonly card: Pick<BillingCard, 'brand' | 'last4' | 'expMonth' | 'expYear'> | null;
	/** What the owner pays in: the main currency of `db3/billing.json` or one of its `currencies`. Every amount here is in it. */
	readonly currency: string;
	/** True once a charge or checkout reached the provider; the currency cannot change after that. */
	readonly currencyLocked: boolean;
	/** Usage so far this month, in minor units, worked out the same way as the invoice. */
	readonly monthToDate: number;
	/** Monthly spend limit in minor units; null once the account has paid an invoice and has no override. */
	readonly spendLimit: number | null;
	/** When paid work stops if the overdue invoice is still unpaid. */
	readonly graceEndsAt: Date | null;
	/** Credits available per bucket in the owner's own wallet. */
	readonly credits: Readonly<Record<string, number>>;
	/** Plan key from `db3/billing.json` plans, or null. */
	readonly plan: string | null;
	/** Everything is free: charges are still made, with their lines, and paid at once without the provider. */
	readonly complimentary: boolean;
}

/** A charge as the owner sees it: a monthly invoice or a credit pack. Amounts are minor units. */
export interface BillingInvoiceSummary {
	readonly id: string;
	readonly kind: 'invoice' | 'credits';
	readonly state: 'pending' | 'paid' | 'failed' | 'refunded' | 'disputed';
	readonly amount: number;
	readonly currency: string;
	/** First day of the month an invoice covers; null for credit packs. */
	readonly periodStart: Date | null;
	readonly lines: readonly BillingInvoiceLine[];
	/** Credit packs: the bucket, wallet and credits granted. */
	readonly bucket: string | null;
	readonly wallet: string | null;
	readonly credits: number | null;
	/** Where the owner pays or confirms a charge that is not paid yet. */
	readonly payUrl: string | null;
	/** Paid at $0 because the account is complimentary. */
	readonly complimentary: boolean;
	readonly paidAt: Date | null;
	readonly createdAt: Date;
}

/** This month so far, worked out exactly as the invoice will be. */
export interface BillingInvoicePreview {
	readonly period: BillingPeriod;
	readonly lines: readonly BillingInvoiceLine[];
	readonly amount: number;
	readonly currency: string;
}

/** A price a spend check counts: `price` starts, and the `replaces` price, if any, stops (a resize). */
export interface BillingSpendPrice {
	readonly price: string;
	readonly replaces?: string | null;
}

/** Answer to "may this owner start something that costs `monthly` more per month?". */
export interface BillingSpendCheck {
	readonly allowed: boolean;
	readonly reason?: 'no_card' | 'suspended' | 'spend_limit';
	/** Usage charges accrued so far in the current UTC month. */
	readonly monthToDate: number;
	/** Projected month total including running resources to month end, plus the new monthly amount. */
	readonly projected: number;
	readonly spendLimit: number | null;
}

/**
 * The app-facing billing API, `app().billing`. Owners are app ids (strings);
 * the app decides what an owner is. Usage calls are cheap database writes; the
 * provider is called only for cards, credit packs and the monthly invoice.
 */
export interface BillingService {
	summary(ownerId: string): Promise<BillingAccountSummary>;
	/** True when the account is complimentary, or a card is saved and the account is active or still in grace. */
	hasBilling(ownerId: string): Promise<boolean>;
	/**
	 * Resolves true as soon as `hasBilling(ownerId)` is true (a card.saved webhook
	 * in this process wakes it at once), or with the final answer after `timeoutMs`.
	 * Lets a CLI wait for card setup without polling.
	 */
	waitForBilling(ownerId: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<boolean>;
	cardSetupUrl(input: { ownerId: string; name: string; email: string; returnUrl: string }): Promise<string>;
	/**
	 * Hosted checkout that buys one credit pack and saves the card in the same step, with promotion
	 * codes allowed: the way to ask a new owner to pay up front. Nothing is recorded until the
	 * provider reports it paid, so an abandoned checkout leaves nothing behind.
	 */
	packCheckoutUrl(input: { ownerId: string; wallet?: string; bucket: string; pack: string; name: string; email: string; returnUrl: string; ipAddress?: string }): Promise<string>;
	/** Opens first-month Checkout for an upfront plan. Verified payment grants credits and starts metering the following month. */
	planCheckoutUrl(input: { ownerId: string; plan: string; name: string; email: string; returnUrl: string; ipAddress?: string }): Promise<string>;
	/**
	 * Runs the listener after an upfront payment commits. Make it safe to retry after a failed delivery.
	 * Returns a function that removes the listener.
	 */
	onPlanStarted(listener: (event: { ownerId: string; plan: string }) => Promise<void> | void): () => void;
	portalUrl(input: { ownerId: string; returnUrl: string }): Promise<string>;

	/**
	 * Makes an owner's account complimentary, or ends that. A complimentary account needs no card and has
	 * no spend limit; its invoices and credit packs are worked out and recorded as for anyone else, then
	 * paid at once without the provider, like a 100% coupon. Use it for the operator's own organizations.
	 */
	setComplimentary(input: { ownerId: string; complimentary: boolean }): Promise<void>;

	/**
	 * Sets the currency the owner pays in: the main currency or one of `currencies` in `db3/billing.json`.
	 * Refused with `BillingCurrencyLockedError` once a charge or checkout reached the provider, because a
	 * provider customer pays in one currency. Complimentary accounts never lock.
	 */
	setCurrency(input: { ownerId: string; currency: string }): Promise<void>;
	/** The currency a new owner in `country` (ISO 3166) starts in, from `currencies[].countries`; the main currency otherwise. */
	currencyForCountry(country: string | null | undefined): string;

	/**
	 * Before creating or resizing a resource: card, status and spend limit, counting a full month more.
	 * `monthly` is a price key from `db3/billing.json`, worked out in the owner's currency (`replaces`
	 * subtracts the price a resize leaves), or a plain main-currency amount converted at the rate.
	 * `projected` and `spendLimit` come back in the owner's currency.
	 */
	checkSpend(ownerId: string, monthly: number | BillingSpendPrice): Promise<BillingSpendCheck>;
	/** Overrides the owner's spend limit, in the owner's currency. Null restores the new-account and first-payment policy. */
	setSpendLimit(input: { ownerId: string; limit: number | null }): Promise<void>;
	/** A resource starts on a `month` or `day` price. Starting it again on a new price ends the old span (resize). */
	startUsage(input: { ownerId: string; resourceId: string; price: string; at?: Date }): Promise<void>;
	/** A resource stops (server destroyed, add-on switched off). Does nothing if it is not running. */
	stopUsage(input: { ownerId: string; resourceId: string; at?: Date }): Promise<void>;
	/** One counted use of a `use` price. The same `key` is recorded once. */
	recordUse(input: { ownerId: string; key: string; price: string; quantity?: number; at?: Date }): Promise<void>;

	/**
	 * Puts the owner on a plan, or none (`null`). The plan's price runs as usage from now (or from
	 * `billFrom`, when time up to then is already paid), so a mid-month change is billed for the
	 * hours each plan ran, on the one monthly invoice; its credits become the owner's monthly
	 * allowance at once. A new allowance amount applies from the next month.
	 */
	setPlan(input: { ownerId: string; plan: string | null; billFrom?: Date }): Promise<void>;
	/** Reads the active plan for the authorized owner. */
	activePlan(ownerId: string): Promise<string | null>;

	/** Prepaid credits: wallets, monthly allowances, packs, holds and spends. */
	readonly credits: CreditsService;

	/** This month's usage so far as invoice lines. */
	previewInvoice(ownerId: string): Promise<BillingInvoicePreview>;
	/** The owner's charges, newest first. */
	invoices(ownerId: string, options?: { limit?: number }): Promise<BillingInvoiceSummary[]>;
	/** Charges one invoice per owner with usage in the period. Safe to run again. */
	invoicePeriod(period: BillingPeriod): Promise<{ invoiced: number; failed: number }>;
	/** Stores and applies one provider webhook. The same provider event applies once. */
	handleWebhook(rawBody: Buffer, signature: string, verify?: BillingWebhookVerifier): Promise<void>;
	/** Retries a previously verified event by its stored provider ID. */
	replayWebhook(eventId: string): Promise<void>;
}
