/**
 * How a price is charged.
 *
 * - `month`: a resource that runs for part or all of a month (a server). Billed by
 *   the started hour at `amount / 672`, capped at `amount` per resource per month.
 * - `day`: a switch-on add-on. Billed per UTC day it was on at any time.
 * - `use`: a counted action. Billed `quantity * amount`.
 */
export type BillingPricePer = 'month' | 'day' | 'use';

/**
 * Something with a price: `amount` is in the app's main currency, and `amounts` may set a
 * hand-picked amount in another currency (`{ "gbp": 900 }`) instead of converting at its rate.
 * All amounts are whole minor units (cents, pence).
 */
export interface BillingAmount {
	readonly amount: number;
	readonly amounts?: Readonly<Record<string, number>>;
}

/** One price from `db3/billing.json`. */
export interface BillingPrice extends BillingAmount {
	readonly per: BillingPricePer;
	/** Line text on the invoice, for example `db3 Server (2 GB)`. */
	readonly label: string;
}

/** A prepaid credit pack bought with one card payment. */
export interface BillingCreditPack extends BillingAmount {
	/** Credits granted when the charge succeeds. */
	readonly credits: number;
}

/**
 * One prepaid credit bucket, for example `ai`. Running out stops only the work
 * that spends this bucket.
 */
export interface BillingCreditBucket {
	readonly label: string;
	readonly packs: Readonly<Record<string, BillingCreditPack>>;
	/** Default auto top-up: buy `pack` when the balance falls below `below` credits. */
	readonly autoTopUp?: { readonly below: number; readonly pack: string };
	/**
	 * How work priced by its cost (such as AI tokens) turns into credits: each credit is worth
	 * `minorPerCredit` minor units of the main currency, and `markup` (0.2 = 20%) is added on top of the cost.
	 */
	readonly fromCost?: { readonly minorPerCredit: number; readonly markup: number };
}

/**
 * A plan: one monthly price that brings monthly credits, such as Pro at $20 with 2,000 AI credits.
 * The price is a `month` price in `prices`, so a plan started mid-month is billed for the hours it ran.
 */
export interface BillingPlan {
	readonly label: string;
	/** A `month` price in `prices`. */
	readonly price: string;
	/** Monthly use-or-lose credits per bucket, given as the owner's allowance. */
	readonly credits: Readonly<Record<string, number>>;
	/**
	 * `true` when the first month is paid up front in a hosted checkout (`planCheckoutUrl`), where
	 * promotion codes work. Off by default: the plan starts with `setPlan` and its first month is on
	 * the monthly invoice like everything else.
	 */
	readonly upfront: boolean;
}

/**
 * A currency other than the main one. Amounts convert at `rate` (main currency to this one,
 * such as 0.8 for USD to GBP) unless an item sets its own in `amounts`.
 */
export interface BillingCurrency {
	readonly rate: number;
	/** Upper-case ISO 3166 country codes whose owners start in this currency, such as `["GB"]`. */
	readonly countries: readonly string[];
}

/**
 * Parsed `db3/billing.json`. Behaviour lives in this checked-in file; the
 * environment holds only provider secrets.
 */
export interface BillingConfig {
	/**
	 * The main currency, an ISO 4217 code in lower case such as `usd`. Every amount in the file is
	 * written in it, and spend limits and reports use it. Owners pay in it unless they use one of `currencies`.
	 */
	readonly currency: string;
	/** Other currencies owners may pay in, by lower-case code. Empty when the app charges in one currency. */
	readonly currencies: Readonly<Record<string, BillingCurrency>>;
	/** Days an account keeps running after a failed invoice before paid work stops. */
	readonly graceDays: number;
	/** Monthly spend limit in minor units until an account's first invoice is paid; per-account overrides live in the database. */
	readonly newAccountSpendLimit: number;
	readonly prices: Readonly<Record<string, BillingPrice>>;
	/** Flat line added once to every month that has other charges, for db3's own costs. Off when absent. */
	readonly platformFee?: BillingAmount & { readonly label: string };
	readonly credits: Readonly<Record<string, BillingCreditBucket>>;
	readonly plans: Readonly<Record<string, BillingPlan>>;
}
