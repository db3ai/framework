import { ActiveRecord } from '../db';
import type { BillingConfig, CreditAllowanceInput, CreditAutoTopUp, CreditBalance, CreditsService, CreditUsage, CreditWalletRef } from './contracts';
import { BillingCreditsExhaustedError } from './BillingErrors';
import { BillingAccount, BillingCreditAllowance, BillingCreditGrant, BillingCreditHold, BillingCreditSpend, type BillingCreditAllocation } from './models';

/** What `Credits` needs from `Billing`: accounts, standing and card charges stay there. */
export interface CreditsHost {
	readonly config: BillingConfig;
	now(): Date;
	/** The owner's account, created when missing. */
	account(ownerId: string): Promise<BillingAccount>;
	suspended(account: BillingAccount): boolean;
	/** Charges a pack to the saved card; its credits arrive through `grantPaidPack`. */
	buyPack(account: BillingAccount, input: { wallet: string | null; bucket: string; pack: string; key?: string; ipAddress?: string }): Promise<{ status: 'paid' | 'pending' | 'failed'; payUrl?: string }>;
	/** True when a pack charge for this wallet's bucket is still waiting on the provider. */
	packPending(account: BillingAccount, wallet: string | null, bucket: string): Promise<boolean>;
	/** Claims or resumes a refill after rechecking the current wallet in the billing account transaction. */
	automaticTopUp?(account: BillingAccount, wallet: CreditWalletRef, trigger: string): Promise<boolean>;
}

interface Wallet {
	readonly account: BillingAccount;
	/** Null for the owner's own wallet. */
	readonly wallet: string | null;
	readonly bucket: string;
}

/**
 * Prepaid credits per wallet: expiring grants spent soonest-expiring first, monthly
 * allowances added on first touch in each period, holds for running work, and spends
 * that remember which grants paid them so a refund goes back to the same grants.
 *
 * Every change runs under a lock on the owner's billing account row, so two spends
 * can never both pass on the same last credits.
 */
export class Credits implements CreditsService {
	readonly #host: CreditsHost;

	constructor(host: CreditsHost) {
		this.#host = host;
	}

	async balance(ref: CreditWalletRef): Promise<CreditBalance> {
		this.#bucket(ref.bucket);
		const account = await BillingAccount.where('ownerId', ref.ownerId).first();
		if (!account) return EMPTY;
		return this.#locked(account, ref, wallet => this.#balance(wallet));
	}

	async canStart(ref: CreditWalletRef): Promise<boolean> {
		this.#bucket(ref.bucket);
		const account = await BillingAccount.where('ownerId', ref.ownerId).first();
		if (!account || this.#host.suspended(account)) return false;
		return this.#locked(account, ref, async wallet => !this.#host.suspended(wallet.account)
			&& (wallet.account.complimentary || (await this.#balance(wallet)).available > 0));
	}

	async grant(input: CreditWalletRef & { credits: number; key: string; source: string; expiresAt?: Date }): Promise<void> {
		this.#bucket(input.bucket);
		positiveWhole(input.credits, 'Credit grant');
		const account = await this.#host.account(input.ownerId);
		await this.#locked(account, input, wallet => this.#addGrant(wallet, { credits: input.credits, key: input.key, source: input.source, expiresAt: input.expiresAt ?? null }));
	}

	async setAllowance(input: CreditWalletRef & { allowance: CreditAllowanceInput | null }): Promise<void> {
		this.#bucket(input.bucket);
		if (input.allowance) positiveWhole(input.allowance.credits, 'Monthly credits');
		const account = await this.#host.account(input.ownerId);
		await this.#locked(account, input, async (wallet) => {
			const existing = await this.#allowance(wallet);
			if (!input.allowance) {
				if (existing) await existing.delete();
				return;
			}
			const allowance = existing ?? BillingCreditAllowance.create({ accountId: account.id, wallet: wallet.wallet, bucket: wallet.bucket, startedAt: this.#host.now(), resumed: false });
			allowance.credits = input.allowance.credits;
			allowance.anchor = input.allowance.anchor ?? null;
			allowance.firstPeriod = input.allowance.firstPeriod ?? 'full';
			await allowance.save();
			await this.#topUpAllowance(wallet);
		});
	}

	async pauseAllowance(ref: CreditWalletRef): Promise<void> {
		await this.#withAllowance(ref, async (allowance) => {
			allowance.pausedAt ??= this.#host.now();
			await allowance.save();
		});
	}

	async resumeAllowance(ref: CreditWalletRef): Promise<void> {
		await this.#withAllowance(ref, async (allowance, wallet) => {
			if (!allowance.pausedAt) return;
			allowance.pausedAt = null;
			allowance.startedAt = this.#host.now();
			allowance.resumed = true;
			await allowance.save();
			await this.#topUpAllowance(wallet);
		});
	}

	async spend(input: CreditWalletRef & { credits: number; key: string; source: string; overdraw?: boolean }): Promise<CreditBalance> {
		return this.#spend(input, false);
	}

	/** Checks standing in the transaction that saves a new debit, preserving an earlier receipt on replay. */
	async spendForAdmission(input: CreditWalletRef & { credits: number; key: string; source: string }): Promise<CreditBalance> {
		return this.#spend(input, true);
	}

	/** Allocates a once-only debit and applies account policy when it admits new work. */
	async #spend(input: CreditWalletRef & { credits: number; key: string; source: string; overdraw?: boolean }, admission: boolean): Promise<CreditBalance> {
		this.#bucket(input.bucket);
		positiveWhole(input.credits, 'Credit spend');
		const account = await this.#host.account(input.ownerId);
		const outcome = await this.#locked(account, input, async (wallet) => {
			const existing = await BillingCreditSpend.where('key', input.key).first();
			assertReceiptWallet(existing, wallet);
			if (admission && !existing && this.#host.suspended(wallet.account)) {
				throw new BillingCreditsExhaustedError(input.ownerId, input.bucket, (await this.#balance(wallet)).available, false, wallet.wallet);
			}
			await this.#clearHold(wallet, input.key);
			if (existing) return { spent: true, balance: await this.#balance(wallet) };
			const before = await this.#balance(wallet);
			if (before.available < input.credits && (admission || !input.overdraw) && !wallet.account.complimentary) return { spent: false, balance: before };
			await this.#addSpend(wallet, input.key, input.source, input.credits);
			return { spent: true, balance: await this.#balance(wallet) };
		});
		const topUpStarted = await this.#topUpIfLow(account, input, outcome.balance, 'spend:' + input.key);
		if (!outcome.spent) throw new BillingCreditsExhaustedError(input.ownerId, input.bucket, outcome.balance.available, topUpStarted, input.wallet ?? null);
		return outcome.balance;
	}

	async settle(input: CreditWalletRef & { key: string; total: number; source: string }): Promise<{ spent: number; balance: CreditBalance }> {
		this.#bucket(input.bucket);
		if (!Number.isSafeInteger(input.total) || input.total < 0) throw new Error('Credit total must be a whole number, 0 or more.');
		const account = await this.#host.account(input.ownerId);
		const outcome = await this.#locked(account, input, async (wallet) => {
			const existing = await BillingCreditSpend.where('key', input.key).first();
			assertReceiptWallet(existing, wallet);
			await this.#clearHold(wallet, input.key);
			const due = input.total - (existing && !existing.refundedAt ? existing.credits : 0);
			if (existing?.refundedAt || due <= 0) return { spent: 0, balance: await this.#balance(wallet) };
			if (existing) await this.#extendSpend(wallet, existing, due);
			else await this.#addSpend(wallet, input.key, input.source, due);
			return { spent: due, balance: await this.#balance(wallet) };
		});
		if (outcome.spent) await this.#topUpIfLow(account, input, outcome.balance, `settle:${input.total}:${input.key}`);
		return outcome;
	}

	async hold(input: CreditWalletRef & { credits: number; key: string; until: Date }): Promise<CreditBalance> {
		this.#bucket(input.bucket);
		positiveWhole(input.credits, 'Credit hold');
		const account = await this.#host.account(input.ownerId);
		const outcome = await this.#locked(account, input, async (wallet) => {
			const existing = await BillingCreditHold.where('key', input.key).first();
			assertReceiptWallet(existing, wallet);
			assertReceiptWallet(await BillingCreditSpend.where('key', input.key).first(), wallet);
			const before = await this.#balance(wallet);
			// A refused replacement keeps the hold the work already has.
			const ownHold = existing?.credits ?? 0;
			if (before.available + ownHold < input.credits && !wallet.account.complimentary) return { held: false, balance: before };
			if (existing) await BillingCreditHold.where('key', input.key).delete();
			await BillingCreditHold.create({ accountId: account.id, wallet: wallet.wallet, bucket: wallet.bucket, credits: input.credits, key: input.key, until: input.until }).save();
			return { held: true, balance: await this.#balance(wallet) };
		});
		if (!outcome.held) {
			const topUpStarted = await this.#topUpIfLow(account, input, outcome.balance, 'hold:' + input.key);
			throw new BillingCreditsExhaustedError(input.ownerId, input.bucket, outcome.balance.available, topUpStarted, input.wallet ?? null);
		}
		return outcome.balance;
	}

	async release(key: string): Promise<void> {
		await BillingCreditHold.where('key', key).delete();
	}

	async refund(key: string): Promise<void> {
		const found = await BillingCreditSpend.where('key', key).first();
		if (!found || found.refundedAt) return;
		const account = await BillingAccount.findOrFail(found.accountId);
		await this.#locked(account, { ownerId: account.ownerId, ...(found.wallet ? { wallet: found.wallet } : {}), bucket: found.bucket }, async () => {
			const spend = await BillingCreditSpend.where('key', key).first();
			if (!spend || spend.refundedAt) return;
			for (const allocation of spend.allocations) {
				const grant = await BillingCreditGrant.find(allocation.grantId);
				if (!grant) continue;
				grant.remaining = Math.min(grant.credits, grant.remaining + allocation.credits);
				await grant.save();
			}
			spend.refundedAt = this.#host.now();
			await spend.save();
		});
	}

	async usage(ownerId: string, options: { since?: Date; wallet?: string } = {}): Promise<CreditUsage[]> {
		const account = await BillingAccount.where('ownerId', ownerId).first();
		if (!account) return [];
		const now = this.#host.now();
		const since = options.since ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
		let query = BillingCreditSpend.getDb()(BillingCreditSpend.table).where('account_id', account.id).whereNull('refunded_at').where('created_at', '>=', since);
		if (options.wallet !== undefined) query = options.wallet ? query.where('wallet', options.wallet) : query.whereNull('wallet');
		const rows = await query.groupBy('wallet', 'bucket', 'source').select('wallet', 'bucket', 'source').sum({ spent: 'credits' }) as Array<{ wallet: string | null; bucket: string; source: string; spent: number | string }>;
		return rows
			.map(row => ({ wallet: row.wallet == null ? null : String(row.wallet), bucket: String(row.bucket), source: String(row.source), credits: Number(row.spent) }))
			.sort((a, b) => b.credits - a.credits);
	}

	forCost(bucket: string, cost: number): number {
		const rate = this.#bucket(bucket).fromCost;
		if (!rate) throw new Error(`db3/billing.json credits.${bucket} has no fromCost.`);
		if (!Number.isFinite(cost) || cost < 0) throw new Error('Cost must be a number, 0 or more.');
		return cost === 0 ? 0 : Math.max(1, Math.ceil(cost * (1 + rate.markup) / rate.minorPerCredit - 1e-9));
	}

	/** Starts a saved-card purchase or resumes the receipt for the caller's key. */
	async buy(input: CreditWalletRef & { pack: string; key?: string; ipAddress?: string }) {
		if (!input.key && !Object.hasOwn(this.#bucket(input.bucket).packs, input.pack)) throw new Error(`Credit pack ${input.pack} is not in db3/billing.json credits.${input.bucket}.`);
		const account = await this.#host.account(input.ownerId);
		return this.#host.buyPack(account, { wallet: input.wallet || null, bucket: input.bucket, pack: input.pack, key: input.key, ipAddress: input.ipAddress });
	}

	/** Serializes changes to the account's wallet selections with refill admission. */
	async setAutoTopUp(input: CreditWalletRef & { pack: string | null }): Promise<void> {
		const bucket = this.#bucket(input.bucket);
		if (input.pack !== null && !Object.hasOwn(bucket.packs, input.pack)) throw new Error(`Credit pack ${input.pack} is not in db3/billing.json credits.${input.bucket}.`);
		if (input.wallet && (!input.wallet.trim() || input.wallet.length > 191)) throw new Error('Provide a valid credit wallet.');
		const account = await this.#host.account(input.ownerId);
		await this.#locked(account, input, async ({ account: fresh, wallet }) => {
			const rest = (fresh.autoTopUp ?? []).filter(topUp => !(topUp.wallet === wallet && topUp.bucket === input.bucket));
			fresh.autoTopUp = input.pack === null ? rest : [...rest, { wallet, bucket: input.bucket, pack: input.pack }];
			await fresh.save();
		});
	}

	async autoTopUps(ownerId: string): Promise<CreditAutoTopUp[]> {
		return (await BillingAccount.where('ownerId', ownerId).first())?.autoTopUp ?? [];
	}

	/** Credits a paid pack charge granted, once. Called by `Billing` when the provider confirms payment. */
	async grantPaidPack(account: BillingAccount, input: { wallet: string | null; bucket: string; credits: number; chargeId: string }): Promise<void> {
		await this.#locked(account, { ownerId: account.ownerId, ...(input.wallet ? { wallet: input.wallet } : {}), bucket: input.bucket }, wallet =>
			this.#addGrant(wallet, { credits: input.credits, key: `charge:${input.chargeId}`, source: 'pack', expiresAt: null }));
	}

	/**
	 * Takes back a refunded or disputed pack: what is left of it goes, and what was already
	 * spent from it becomes owed, taken from the next grant.
	 */
	async reversePack(account: BillingAccount, chargeId: string): Promise<void> {
		const found = await BillingCreditGrant.where('key', `charge:${chargeId}`).first();
		if (!found) return;
		await this.#locked(account, { ownerId: account.ownerId, ...(found.wallet ? { wallet: found.wallet } : {}), bucket: found.bucket }, async () => {
			const grant = await BillingCreditGrant.where('key', `charge:${chargeId}`).firstOrFail();
			const used = grant.credits - grant.remaining;
			grant.remaining = 0;
			await grant.save();
			if (used > 0 && !(await BillingCreditSpend.where('key', `reversal:${chargeId}`).first())) {
				await BillingCreditSpend.create({ accountId: account.id, wallet: grant.wallet, bucket: grant.bucket, credits: used, owed: used, allocations: [], key: `reversal:${chargeId}`, source: 'reversal' }).save();
			}
		});
	}

	async #withAllowance(ref: CreditWalletRef, change: (allowance: BillingCreditAllowance, wallet: Wallet) => Promise<void>): Promise<void> {
		this.#bucket(ref.bucket);
		const account = await BillingAccount.where('ownerId', ref.ownerId).first();
		if (!account) return;
		await this.#locked(account, ref, async (wallet) => {
			const allowance = await this.#allowance(wallet);
			if (allowance) await change(allowance, wallet);
		});
	}

	/**
	 * Runs `callback` holding the account row lock, after adding this period's monthly
	 * credits and dropping finished holds, so every read and change sees the same state.
	 */
	async #locked<T>(account: BillingAccount, ref: CreditWalletRef, callback: (wallet: Wallet) => Promise<T>): Promise<T> {
		return BillingAccount.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const fresh = await BillingAccount.where('id', account.id).forUpdate().firstOrFail();
			const wallet = { account: fresh, wallet: ref.wallet || null, bucket: ref.bucket };
			await BillingCreditHold.where('accountId', account.id).where('until', '<=', this.#host.now()).delete();
			await this.#topUpAllowance(wallet);
			return callback(wallet);
		}));
	}

	async #allowance(wallet: Wallet) {
		return inWallet(BillingCreditAllowance.where('accountId', wallet.account.id).where('bucket', wallet.bucket), wallet).first();
	}

	/**
	 * Adds this period's allowance grant if it is missing. The key names the wallet and period, not the
	 * allowance, so ending and restarting an allowance (cancelling and choosing a plan again) in one
	 * period never grants twice.
	 */
	async #topUpAllowance(wallet: Wallet): Promise<void> {
		const allowance = await this.#allowance(wallet);
		if (!allowance || allowance.pausedAt) return;
		const now = this.#host.now();
		const period = periodAt(allowance.anchor, now);
		let credits = allowance.credits;
		if (allowance.startedAt > period.start && (allowance.resumed || allowance.firstPeriod === 'prorated')) {
			credits = Math.floor(allowance.credits * (period.end.getTime() - allowance.startedAt.getTime()) / (period.end.getTime() - period.start.getTime()));
		}
		if (credits <= 0) return;
		await this.#addGrant(wallet, { credits, key: `allowance:${wallet.account.id}:${wallet.wallet ?? ''}:${wallet.bucket}:${period.start.toISOString()}`, source: 'allowance', expiresAt: period.end });
	}

	/** Adds a grant once per key, then pays anything owed from it, oldest first. */
	async #addGrant(wallet: Wallet, input: { credits: number; key: string; source: string; expiresAt: Date | null }): Promise<void> {
		const existing = await BillingCreditGrant.where('key', input.key).first();
		assertReceiptWallet(existing, wallet);
		if (existing) return;
		const grant = BillingCreditGrant.create({ accountId: wallet.account.id, wallet: wallet.wallet, bucket: wallet.bucket, credits: input.credits, remaining: input.credits, expiresAt: input.expiresAt, key: input.key, source: input.source });
		await grant.save();
		const owing = await this.#spends(wallet).where('owed', '>', 0).whereNull('refundedAt').orderBy('createdAt').orderBy('id').all();
		for (const spend of owing) {
			if (grant.remaining === 0) break;
			const paid = Math.min(spend.owed, grant.remaining);
			grant.remaining -= paid;
			spend.owed -= paid;
			spend.allocations = [...spend.allocations, { grantId: grant.id, credits: paid }];
			await spend.save();
		}
		await grant.save();
	}

	async #addSpend(wallet: Wallet, key: string, source: string, credits: number): Promise<void> {
		const { allocations, owed } = await this.#allocate(wallet, credits);
		await BillingCreditSpend.create({ accountId: wallet.account.id, wallet: wallet.wallet, bucket: wallet.bucket, credits, owed, allocations, key, source }).save();
	}

	async #extendSpend(wallet: Wallet, spend: BillingCreditSpend, credits: number): Promise<void> {
		const { allocations, owed } = await this.#allocate(wallet, credits);
		spend.credits += credits;
		spend.owed += owed;
		spend.allocations = [...spend.allocations, ...allocations];
		await spend.save();
	}

	/** Takes `credits` from live grants, soonest-expiring first; what they cannot cover is owed. */
	async #allocate(wallet: Wallet, credits: number): Promise<{ allocations: BillingCreditAllocation[]; owed: number }> {
		const allocations: BillingCreditAllocation[] = [];
		let left = credits;
		for (const grant of await this.#liveGrants(wallet)) {
			if (left === 0) break;
			const take = Math.min(left, grant.remaining);
			grant.remaining -= take;
			await grant.save();
			allocations.push({ grantId: grant.id, credits: take });
			left -= take;
		}
		return { allocations, owed: left };
	}

	async #liveGrants(wallet: Wallet): Promise<BillingCreditGrant[]> {
		const now = this.#host.now();
		const grants = await this.#grants(wallet).where('remaining', '>', 0).all();
		return grants
			.filter(grant => !grant.expiresAt || grant.expiresAt > now)
			.sort((a, b) => (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
	}

	async #balance(wallet: Wallet): Promise<CreditBalance> {
		const grants = await this.#liveGrants(wallet);
		const current = grants.find(grant => grant.source === 'allowance');
		const extra = grants.filter(grant => grant !== current).reduce((sum, grant) => sum + grant.remaining, 0);
		const held = (await this.#holds(wallet).all()).reduce((sum, hold) => sum + hold.credits, 0);
		const owed = (await this.#spends(wallet).where('owed', '>', 0).whereNull('refundedAt').all()).reduce((sum, spend) => sum + spend.owed, 0);
		const left = current?.remaining ?? 0;
		return {
			available: left + extra - held - owed,
			monthly: current?.expiresAt ? { credits: current.credits, left, endsAt: current.expiresAt } : null,
			extra,
			held,
			owed,
		};
	}

	#grants(wallet: Wallet) {
		return inWallet(BillingCreditGrant.where('accountId', wallet.account.id).where('bucket', wallet.bucket), wallet);
	}

	#spends(wallet: Wallet) {
		return inWallet(BillingCreditSpend.where('accountId', wallet.account.id).where('bucket', wallet.bucket), wallet);
	}

	#holds(wallet: Wallet) {
		return inWallet(BillingCreditHold.where('accountId', wallet.account.id).where('bucket', wallet.bucket), wallet);
	}

	/** Releases a matching reservation inside the wallet transaction that will record its spend. */
	async #clearHold(wallet: Wallet, key: string): Promise<void> {
		const existing = await BillingCreditHold.where('key', key).first();
		assertReceiptWallet(existing, wallet);
		if (existing) await this.#holds(wallet).where('key', key).delete();
	}

	/** Sends a refill attempt after the ledger commits, keeping payment failures separate from the debit. */
	async #topUpIfLow(account: BillingAccount, ref: CreditWalletRef, balance: CreditBalance, trigger: string): Promise<boolean> {
		const below = this.#bucket(ref.bucket).autoTopUp?.below ?? 0;
		if (balance.available >= below) return false;
		if (this.#host.automaticTopUp) {
			try { return await this.#host.automaticTopUp(account, ref, trigger); } catch { return false; }
		}
		const wallet = ref.wallet || null;
		const fresh = await BillingAccount.find(account.id);
		const topUp = (fresh?.autoTopUp ?? []).find(item => item.wallet === wallet && item.bucket === ref.bucket);
		if (!fresh || !topUp) return false;
		if (await this.#host.packPending(fresh, wallet, ref.bucket)) return true;
		try {
			return (await this.#host.buyPack(fresh, { wallet, bucket: ref.bucket, pack: topUp.pack })).status !== 'failed';
		} catch {
			return false;
		}
	}

	#bucket(bucket: string) {
		if (!Object.hasOwn(this.#host.config.credits, bucket)) throw new Error(`Credit bucket ${bucket} is not in db3/billing.json.`);
		return this.#host.config.credits[bucket];
	}
}

/** Prevents a retried operation key from changing the grants or reservation in a different scope. */
function assertReceiptWallet(receipt: { accountId: string; wallet: string | null; bucket: string } | null, wallet: Wallet): void {
	if (receipt && (receipt.accountId !== wallet.account.id || (receipt.wallet || null) !== wallet.wallet || receipt.bucket !== wallet.bucket)) {
		throw new Error('Credit key belongs to another wallet.');
	}
}

/** Narrows a query to one wallet; the owner's own wallet is stored as null. */
function inWallet<Q extends { where(column: string, value: unknown): Q; whereNull(column: string): Q }>(query: Q, wallet: Wallet): Q {
	return wallet.wallet === null ? query.whereNull('wallet') : query.where('wallet', wallet.wallet);
}

const EMPTY: CreditBalance = { available: 0, monthly: null, extra: 0, held: 0, owed: 0 };

function positiveWhole(value: number, what: string) {
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${what} must be a whole number above 0.`);
}

/**
 * The monthly period holding `at`: calendar months (UTC) without an anchor, otherwise
 * months counted from the anchor, with a 31st falling back to the month's last day.
 */
export function periodAt(anchor: Date | null, at: Date): { start: Date; end: Date } {
	if (!anchor) return { start: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)), end: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)) };
	let months = (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth();
	if (addMonths(anchor, months) > at) months -= 1;
	return { start: addMonths(anchor, months), end: addMonths(anchor, months + 1) };
}

function addMonths(date: Date, months: number): Date {
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth() + months;
	const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return new Date(Date.UTC(year, month, Math.min(date.getUTCDate(), last), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}
