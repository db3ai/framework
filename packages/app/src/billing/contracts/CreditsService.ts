/**
 * Where credits sit. `ownerId` pays (its card, its invoices); `wallet` splits that
 * owner's credits when the app needs to, such as `website:42`. Leave `wallet` out
 * and the owner has one wallet. `bucket` is what the credits are for, from
 * `credits` in `db3/billing.json`, such as `ai`.
 */
export interface CreditWalletRef {
	readonly ownerId: string;
	readonly wallet?: string;
	readonly bucket: string;
}

/** What a wallet holds now. */
export interface CreditBalance {
	/** Credits that can be spent now: monthly + extra − held − owed. Negative when work ran past zero. */
	readonly available: number;
	/** This period's allowance, or null when the wallet has none (or it is paused and has nothing left). */
	readonly monthly: { readonly credits: number; readonly left: number; readonly endsAt: Date } | null;
	/** Credits that never expire: packs bought, coupons, admin grants and refunds. Spent after monthly credits. */
	readonly extra: number;
	/** Credits set aside by holds for work still running. */
	readonly held: number;
	/** Credits that finished work spent past zero, taken from the next grant. */
	readonly owed: number;
}

/**
 * A wallet's monthly allowance: `credits` arrive at the start of each period and
 * lapse at its end (use or lose).
 */
export interface CreditAllowanceInput {
	readonly credits: number;
	/**
	 * A moment the periods count from, such as the app's own subscription date. Leave it out to
	 * follow the owner's bill, which is each calendar month (UTC), so one owner has one bill date.
	 */
	readonly anchor?: Date;
	/**
	 * A wallet that starts mid-period gets the `full` allowance for that first part (the default)
	 * or a `prorated` share. Resuming a paused allowance always gets a prorated share.
	 */
	readonly firstPeriod?: 'full' | 'prorated';
}

/** Credits one source spent from one wallet's bucket. */
export interface CreditUsage {
	/** The wallet, or null for the owner's own. */
	readonly wallet: string | null;
	readonly bucket: string;
	/** What the spend named, such as an app id (`studio`) or an agent name. */
	readonly source: string;
	readonly credits: number;
}

/** An automatic top-up: buy `pack` into this wallet when its bucket runs low. */
export interface CreditAutoTopUp {
	readonly wallet: string | null;
	readonly bucket: string;
	readonly pack: string;
}

/**
 * Prepaid credits, `app().billing.credits`. Every change is keyed, so a retry
 * applies once. Monthly allowances need no scheduler: each period's credits are
 * added the first time anything reads or spends that wallet in the new period.
 *
 * Spending takes the soonest-expiring credits first, so this month's allowance
 * goes before packs, which never expire.
 */
export interface CreditsService {
	balance(ref: CreditWalletRef): Promise<CreditBalance>;
	/** May new work start? Credits above 0, or the owner is complimentary. Never when the owner is suspended. */
	canStart(ref: CreditWalletRef): Promise<boolean>;

	/** Adds credits once per `key`. With `expiresAt` they lapse then; without it they last until spent. */
	grant(input: CreditWalletRef & { credits: number; key: string; source: string; expiresAt?: Date }): Promise<void>;
	/** Gives the wallet `credits` every period. `null` ends the allowance; credits already granted keep their expiry. */
	setAllowance(input: CreditWalletRef & { allowance: CreditAllowanceInput | null }): Promise<void>;
	/** Stops monthly credits until resumed, for a paused plan. Credits already granted keep their expiry. */
	pauseAllowance(ref: CreditWalletRef): Promise<void>;
	/** Starts monthly credits again, with a prorated share for the rest of the current period. */
	resumeAllowance(ref: CreditWalletRef): Promise<void>;

	/**
	 * Spends once per `key`. Throws `BillingCreditsExhaustedError` when too few credits are
	 * available, unless `overdraw` records work that already happened; the shortfall is then
	 * owed and taken from the next grant. A hold with the same key is released.
	 */
	spend(input: CreditWalletRef & { credits: number; key: string; source: string; overdraw?: boolean }): Promise<CreditBalance>;
	/** Checks account standing and records a single admission debit. A matching receipt replays the original decision. */
	spendForAdmission(input: CreditWalletRef & { credits: number; key: string; source: string }): Promise<CreditBalance>;
	/**
	 * Brings what `key` has spent up to `total`, for work whose cost grows as it runs (an AI run
	 * that is stopped, retried or continued). Spends only the difference, always past zero, never
	 * gives credits back, and releases a hold with the same key.
	 */
	settle(input: CreditWalletRef & { key: string; total: number; source: string }): Promise<{ spent: number; balance: CreditBalance }>;
	/**
	 * Sets `credits` aside for work about to run, so parallel work cannot start on the same last
	 * credits. Holding again with the same key replaces its amount. A hold is never a charge: it
	 * ends when the same key is spent or settled, when released, or at `until`.
	 * Throws `BillingCreditsExhaustedError` when not enough is available, unless the owner is complimentary.
	 */
	hold(input: CreditWalletRef & { credits: number; key: string; until: Date }): Promise<CreditBalance>;
	release(key: string): Promise<void>;
	/** Gives a spend back to the grants it came from. Credits from a grant that has since expired stay expired. */
	refund(key: string): Promise<void>;

	/** Credits spent since a moment (default: the start of this month), per wallet, bucket and source, most first. */
	usage(ownerId: string, options?: { since?: Date; wallet?: string }): Promise<CreditUsage[]>;
	/**
	 * Credits for work that cost `cost` minor units (fractions allowed, such as 0.37 cents of AI
	 * tokens), using the bucket's `fromCost`; rounds up, and any cost above 0 is at least 1 credit.
	 */
	forCost(bucket: string, cost: number): number;

	/** Charges a pack to the saved card. Reuse an owner-scoped key to resume the same purchase. */
	buy(input: CreditWalletRef & { pack: string; key?: string; ipAddress?: string }): Promise<{ status: 'paid' | 'pending' | 'failed'; payUrl?: string }>;
	/** Buys `pack` automatically when the wallet's bucket falls below the bucket's `autoTopUp.below`; `null` turns it off. */
	setAutoTopUp(input: CreditWalletRef & { pack: string | null }): Promise<void>;
	autoTopUps(ownerId: string): Promise<CreditAutoTopUp[]>;
}
