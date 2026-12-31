import { createHash, randomUUID } from 'node:crypto';
import { ActiveRecord } from '../db';
import type {
	BillingAccountStatus,
	BillingAccountSummary,
	BillingCard,
	BillingChargeStatus,
	BillingInvoicePreview,
	BillingInvoiceSummary,
	BillingConfig,
	BillingPeriod,
	BillingPlan,
	BillingProvider,
	BillingProviderEvent,
	BillingService,
	BillingSpendCheck,
	BillingSpendPrice,
	BillingUsageSpan,
	BillingUse,
	BillingWebhookVerifier,
	CreditWalletRef,
} from './contracts';
import { amountIn, convertAmount, currencyForCountry } from './billingAmounts';
import { BillingCurrencyLockedError, BillingNotSetUpError, BillingWebhookPayloadError, BillingWebhookPendingError } from './BillingErrors';
import { Credits } from './Credits';
import { BillingAccount, BillingCharge, BillingEventRecord, BillingUsageRecord, BillingUseRecord } from './models';
import { usageInvoiceLines } from './usageInvoiceLines';

const DAY = 86_400_000;
/** The usage resource a plan's monthly price runs on. */
const PLAN_RESOURCE = 'plan';
const TOP_UP_PREFIX = 'credits:auto:';

export interface BillingOptions {
	readonly config: BillingConfig;
	/** Payment provider adapter, for example `stripeBillingProvider()` from `@db3.ai/billing-stripe`. */
	readonly provider?: BillingProvider;
	/** Clock for tests. */
	readonly now?: () => Date;
}

/**
 * Usage-based billing per owner: saved card, usage spans and counted uses,
 * prepaid credit buckets, one invoice a month and a spend limit.
 *
 * Provider calls always happen outside database transactions, keyed so a retry
 * after a crash reaches the same provider object. Webhooks bring the result back.
 */
export class Billing implements BillingService {
	readonly config: BillingConfig;
	readonly #provider: BillingProvider | undefined;
	readonly #now: () => Date;
	readonly #waiters = new Map<string, Set<() => void>>();
	readonly #planListeners = new Set<(event: { ownerId: string; plan: string }) => Promise<void> | void>();
	readonly credits: Credits;

	constructor(options: BillingOptions) {
		this.config = options.config;
		this.#provider = options.provider;
		this.#now = options.now ?? (() => new Date());
		this.credits = new Credits({
			config: this.config,
			now: () => this.#now(),
			account: ownerId => this.#account(ownerId),
			suspended: account => this.#status(account) === 'suspended',
			buyPack: (account, input) => this.#buyPack(account, input),
			automaticTopUp: (account, wallet, trigger) => this.#automaticTopUp(account, wallet, trigger),
			packPending: async (account, wallet, bucket) => (await BillingCharge.where('accountId', account.id).where('kind', 'credits').where('bucket', bucket).where('state', 'pending').all()).some(charge => (charge.wallet || null) === wallet),
		});
	}

	async summary(ownerId: string): Promise<BillingAccountSummary> {
		const account = await BillingAccount.where('ownerId', ownerId).first();
		const credits = Object.fromEntries(await Promise.all(Object.keys(this.config.credits).map(async bucket => [bucket, (await this.credits.balance({ ownerId, bucket })).available] as const)));
		if (!account) return { ownerId, status: 'none', currency: this.config.currency, currencyLocked: false, card: null, monthToDate: 0, spendLimit: this.config.newAccountSpendLimit, graceEndsAt: null, credits, plan: null, complimentary: false };
		const now = this.#now();
		return {
			ownerId,
			status: this.#status(account),
			currency: this.#currency(account),
			currencyLocked: Boolean(account.currencyLockedAt),
			card: account.cardLast4 ? { brand: account.cardBrand ?? '', last4: account.cardLast4, expMonth: account.cardExpMonth ?? 0, expYear: account.cardExpYear ?? 0 } : null,
			monthToDate: await this.#total(account, { start: monthStart(now), end: now }),
			spendLimit: this.#spendLimit(account),
			graceEndsAt: this.#graceEndsAt(account),
			credits,
			plan: account.plan,
			complimentary: account.complimentary,
		};
	}

	async hasBilling(ownerId: string): Promise<boolean> {
		const account = await BillingAccount.where('ownerId', ownerId).first();
		if (account?.complimentary) return this.#status(account) !== 'suspended';
		if (!account?.cardLast4) return false;
		const status = this.#status(account);
		return status === 'active' || status === 'past_due';
	}

	async waitForBilling(ownerId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
		if (await this.hasBilling(ownerId)) return true;
		await new Promise<void>((resolve) => {
			const waiters = this.#waiters.get(ownerId) ?? new Set();
			this.#waiters.set(ownerId, waiters);
			const done = () => {
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', done);
				waiters.delete(done);
				if (waiters.size === 0) this.#waiters.delete(ownerId);
				resolve();
			};
			const timer = setTimeout(done, options.timeoutMs ?? 60_000);
			options.signal?.addEventListener('abort', done, { once: true });
			waiters.add(done);
		});
		return this.hasBilling(ownerId);
	}

	async cardSetupUrl(input: { ownerId: string; name: string; email: string; returnUrl: string }): Promise<string> {
		const provider = this.#requireProvider(input.ownerId);
		const { account, customerId } = await this.#customer(input.ownerId, input.name, input.email);
		const { url } = await provider.cardSetupUrl({ customerId, returnUrl: input.returnUrl, idempotencyKey: `card-setup:${account.id}:${randomUUID()}` });
		return url;
	}

	async packCheckoutUrl(input: { ownerId: string; wallet?: string; bucket: string; pack: string; name: string; email: string; returnUrl: string; ipAddress?: string }): Promise<string> {
		const bucket = Object.hasOwn(this.config.credits, input.bucket) ? this.config.credits[input.bucket] : undefined;
		const pack = bucket && Object.hasOwn(bucket.packs, input.pack) ? bucket.packs[input.pack] : undefined;
		if (!bucket || !pack) throw new Error(`Credit pack ${input.pack} is not in db3/billing.json credits.${input.bucket}.`);
		if (input.wallet && (!input.wallet.trim() || input.wallet.length > 191)) throw new Error('Provide a valid credit wallet.');
		const provider = this.#requireProvider(input.ownerId);
		const { account, customerId } = await this.#customer(input.ownerId, input.name, input.email);
		if (this.#status(account) === 'suspended') throw new BillingNotSetUpError(account.ownerId, `Billing is suspended for ${account.ownerId}.`);
		const currency = await this.#lockCurrency(account);
		const { url } = await provider.packCheckoutUrl({
			customerId, currency, amount: amountIn(this.config, pack, currency),
			description: `${bucket.label}: ${pack.credits}`,
			purchase: { bucket: input.bucket, wallet: input.wallet ?? null, credits: pack.credits },
			returnUrl: input.returnUrl, idempotencyKey: `pack-checkout:${account.id}:${randomUUID()}`,
			risk: { accountId: account.id, accountCreatedAt: account.createdAt, ipAddress: input.ipAddress },
		});
		return url;
	}

	async planCheckoutUrl(input: { ownerId: string; plan: string; name: string; email: string; returnUrl: string; ipAddress?: string }): Promise<string> {
		const plan = this.#plan(input.plan);
		if (!plan.upfront) throw new Error(`Plan ${input.plan} is not paid up front; set "upfront": true on it in db3/billing.json, or start it with setPlan.`);
		const provider = this.#requireProvider(input.ownerId);
		const { account, customerId } = await this.#customer(input.ownerId, input.name, input.email);
		if (this.#status(account) === 'suspended') throw new BillingNotSetUpError(account.ownerId, `Billing is suspended for ${account.ownerId}.`);
		if (!Object.hasOwn(this.config.prices, plan.price)) throw new Error(`Plan ${input.plan} names price ${plan.price}, which is not in db3/billing.json prices.`);
		const currency = await this.#lockCurrency(account);
		const { url } = await provider.planCheckoutUrl({
			customerId, currency, amount: this.#priceIn(plan.price, currency),
			description: `${plan.label}: first month`, purchase: { plan: input.plan },
			returnUrl: input.returnUrl, idempotencyKey: `plan-checkout:${account.id}:${randomUUID()}`,
			risk: { accountId: account.id, accountCreatedAt: account.createdAt, ipAddress: input.ipAddress },
		});
		return url;
	}

	onPlanStarted(listener: (event: { ownerId: string; plan: string }) => Promise<void> | void): () => void {
		this.#planListeners.add(listener);
		return () => { this.#planListeners.delete(listener); };
	}

	async portalUrl(input: { ownerId: string; returnUrl: string }): Promise<string> {
		const provider = this.#requireProvider(input.ownerId);
		const account = await BillingAccount.where('ownerId', input.ownerId).first();
		if (!account?.providerCustomerId) throw new BillingNotSetUpError(input.ownerId);
		return (await provider.portalUrl({ customerId: account.providerCustomerId, returnUrl: input.returnUrl })).url;
	}

	async setComplimentary(input: { ownerId: string; complimentary: boolean }): Promise<void> {
		const account = await this.#account(input.ownerId);
		if (account.complimentary === input.complimentary) return;
		account.complimentary = input.complimentary;
		await account.save();
		this.#wakeBillingWaiters(account.ownerId);
	}

	/** Changes the recurring price and wallet allowances in one account transaction. */
	async setCurrency(input: { ownerId: string; currency: string }): Promise<void> {
		if (input.currency !== this.config.currency && !Object.hasOwn(this.config.currencies, input.currency)) throw new Error(`Currency ${input.currency} is not in db3/billing.json.`);
		const currency = input.currency === this.config.currency ? null : input.currency;
		// An owner with no account already pays in the main currency; choosing it creates nothing.
		if (currency === null && !await BillingAccount.where('ownerId', input.ownerId).first()) return;
		const account = await this.#account(input.ownerId);
		if (this.#currency(account) === input.currency) return;
		// An account that paid through the provider before currencies existed has no lock yet; its history fixes it.
		if (!account.currencyLockedAt && await this.#sentToProvider(account)) await this.#lockCurrency(account);
		if (account.currencyLockedAt) throw new BillingCurrencyLockedError(account.ownerId, this.#currency(account));
		// Conditional update: a charge that locks the currency between the read above and this write wins.
		const changed = await BillingAccount.where('id', account.id).whereNull('currencyLockedAt').patch({ currency });
		if (!changed) throw new BillingCurrencyLockedError(account.ownerId, this.#currency(await BillingAccount.findOrFail(account.id)));
	}

	currencyForCountry(country: string | null | undefined): string {
		return currencyForCountry(this.config, country);
	}

	async setPlan(input: { ownerId: string; plan: string | null; billFrom?: Date }): Promise<void> {
		if (input.plan !== null && !Object.hasOwn(this.config.plans, input.plan)) throw new Error(`Plan ${input.plan} is not in db3/billing.json plans.`);
		const plan = input.plan === null ? null : this.config.plans[input.plan];
		const account = await this.#account(input.ownerId);
		// The active plan, its usage change and allowance settings must succeed together. Nested account writes use savepoints.
		await this.#locked(account.id, async () => {
			const fresh = await BillingAccount.findOrFail(account.id);
			const previous = fresh.plan && Object.hasOwn(this.config.plans, fresh.plan) ? this.config.plans[fresh.plan] : null;
			if (plan) await this.startUsage({ ownerId: input.ownerId, resourceId: PLAN_RESOURCE, price: plan.price, ...(input.billFrom ? { at: input.billFrom } : {}) });
			else await this.stopUsage({ ownerId: input.ownerId, resourceId: PLAN_RESOURCE });
			for (const bucket of new Set([...Object.keys(previous?.credits ?? {}), ...Object.keys(plan?.credits ?? {})])) {
				const credits = plan && Object.hasOwn(plan.credits, bucket) ? plan.credits[bucket] : 0;
				await this.credits.setAllowance({ ownerId: input.ownerId, bucket, allowance: credits > 0 ? { credits } : null });
			}
			fresh.plan = input.plan;
			await fresh.save();
		});
	}

	/** Reads the active plan of an authorized billing owner. */
	async activePlan(ownerId: string): Promise<string | null> {
		return (await BillingAccount.where('ownerId', ownerId).first())?.plan ?? null;
	}

	async checkSpend(ownerId: string, input: number | BillingSpendPrice): Promise<BillingSpendCheck> {
		const account = await BillingAccount.where('ownerId', ownerId).first();
		const currency = account ? this.#currency(account) : this.config.currency;
		const monthly = typeof input === 'number' ? convertAmount(this.config, input, currency) : this.#priceIn(input.price, currency) - (input.replaces ? this.#priceIn(input.replaces, currency) : 0);
		const spendLimit = account ? this.#spendLimit(account) : this.config.newAccountSpendLimit;
		const now = this.#now();
		const monthToDate = account ? await this.#total(account, { start: monthStart(now), end: now }) : 0;
		const month = account ? await this.#total(account, { start: monthStart(now), end: nextMonth(now) }) : 0;
		// The platform fee only appears once a month has charges, so the first resource brings it in.
		const fee = month === 0 && monthly > 0 && this.config.platformFee ? amountIn(this.config, this.config.platformFee, currency) : 0;
		const projected = month + monthly + fee;
		const result = { monthToDate, projected, spendLimit };
		if (account?.complimentary) return this.#status(account) === 'suspended' ? { allowed: false, reason: 'suspended', ...result } : { allowed: true, ...result, spendLimit: null };
		if (!account?.cardLast4) return { allowed: false, reason: 'no_card', ...result };
		if (this.#status(account) === 'suspended') return { allowed: false, reason: 'suspended', ...result };
		if (spendLimit !== null && projected > spendLimit) return { allowed: false, reason: 'spend_limit', ...result };
		return { allowed: true, ...result };
	}

	/** Sets the owner's spending override without changing the account's card or payment standing. */
	async setSpendLimit({ ownerId, limit }: { ownerId: string; limit: number | null }): Promise<void> {
		if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Billing spend limit must be a nonnegative minor-unit amount.');
		const account = await this.#account(ownerId);
		account.spendLimit = limit;
		await account.save();
	}

	async startUsage(input: { ownerId: string; resourceId: string; price: string; at?: Date }): Promise<void> {
		const price = this.config.prices[input.price];
		if (price?.per !== 'month' && price?.per !== 'day') throw new Error(`Billing price ${input.price} must be a month or day price in db3/billing.json.`);
		const at = meterTime(input.at ?? this.#now());
		const account = await this.#account(input.ownerId);
		// Ending the running span and starting the next must land together, or a crash
		// between them stops billing the resource; the account lock stops two starts
		// for one resource both leaving an open span.
		await this.#locked(account.id, async () => {
			const open = await BillingUsageRecord.where('accountId', account.id).where('resourceId', input.resourceId).whereNull('endedAt').first();
			if (open?.price === input.price) return;
			if (open) {
				open.endedAt = at;
				await open.save();
			}
			await BillingUsageRecord.create({ accountId: account.id, resourceId: input.resourceId, price: input.price, startedAt: at, endedAt: null }).save();
		});
	}

	async stopUsage(input: { ownerId: string; resourceId: string; at?: Date }): Promise<void> {
		const account = await BillingAccount.where('ownerId', input.ownerId).first();
		if (!account) return;
		// Serialize with resize so a stop cannot close a stale span while a replacement opens.
		await this.#locked(account.id, async () => {
			await BillingUsageRecord.where('accountId', account.id).where('resourceId', input.resourceId).whereNull('endedAt').patch({ endedAt: meterTime(input.at ?? this.#now()) });
		});
	}

	async recordUse(input: { ownerId: string; key: string; price: string; quantity?: number; at?: Date }): Promise<void> {
		if (this.config.prices[input.price]?.per !== 'use') throw new Error(`Billing price ${input.price} must be a use price in db3/billing.json.`);
		const account = await this.#account(input.ownerId);
		if (await BillingUseRecord.where('key', input.key).first()) return;
		try {
			await BillingUseRecord.create({ accountId: account.id, key: input.key, price: input.price, quantity: input.quantity ?? 1, at: meterTime(input.at ?? this.#now()) }).save();
		} catch (error) {
			if (!(await BillingUseRecord.where('key', input.key).first())) throw error;
		}
	}

	/** Freezes one purchase per key and applies the provider's result atomically with its wallet grant. */
	async #buyPack(account: BillingAccount, input: { wallet: string | null; bucket: string; pack: string; key?: string; ipAddress?: string }) {
		if (input.wallet && (!input.wallet.trim() || input.wallet.length > 191)
			|| input.key && (!input.key.trim() || input.key.length > 191)) throw new Error('Provide a valid credit wallet and purchase key.');
		const key = input.key ? createHash('sha256').update(account.id + ':' + input.key).digest('hex') : randomUUID();
		const idempotencyKey = 'credits:' + key;
		// A retry must use the same pack and customer. Lock the account before creating its purchase receipt.
		const charge = await this.#locked(account.id, async () => {
			const saved = await BillingCharge.where('idempotencyKey', idempotencyKey).first();
			if (saved) {
				if (saved.bucket !== input.bucket || (saved.wallet || null) !== input.wallet || saved.lines?.[0]?.price !== input.pack) {
					throw new Error('Credit purchase key belongs to another pack or wallet.');
				}
				return saved;
			}
			return this.#insertPack(await BillingAccount.findOrFail(account.id), input, idempotencyKey);
		});
		return this.#collectPack(account, charge, input.ipAddress);
	}

	/** Retains one in-flight refill per wallet and checks current balance before starting a new one. */
	async #automaticTopUp(account: BillingAccount, ref: CreditWalletRef, trigger: string): Promise<boolean> {
		const wallet = ref.wallet || null;
		const key = TOP_UP_PREFIX + createHash('sha256').update(JSON.stringify([account.id, wallet, ref.bucket, trigger])).digest('hex');
		// The balance may have changed since the debit. Choose or create the pending purchase under the same account lock.
		const charge = await this.#locked(account.id, async () => {
			const fresh = await BillingAccount.findOrFail(account.id);
			const selection = fresh.autoTopUp?.find(topUp => topUp.wallet === wallet && topUp.bucket === ref.bucket);
			if (!selection || this.#status(fresh) === 'suspended') return null;
			const existing = await BillingCharge.where('idempotencyKey', key).first();
			if (existing) return existing;
			const pending = (await BillingCharge.where('accountId', account.id).where('kind', 'credits').where('bucket', ref.bucket)
				.where('state', 'pending').orderBy('id').all()).find(item => (item.wallet || null) === wallet);
			const below = this.config.credits[ref.bucket]?.autoTopUp?.below ?? 0;
			if (pending || (await this.credits.balance(ref)).available >= below) return pending ?? null;
			return this.#insertPack(fresh, { wallet, bucket: ref.bucket, pack: selection.pack }, key);
		});
		if (!charge) return false;
		if (!charge.idempotencyKey.startsWith(TOP_UP_PREFIX)) return true;
		return (await this.#collectPack(account, charge)).status !== 'failed';
	}

	/** Saves the pack terms and payment route while the caller holds the account lock. */
	async #insertPack(account: BillingAccount, input: { wallet: string | null; bucket: string; pack: string }, idempotencyKey: string) {
		if (!account.complimentary && (!account.cardLast4 || !account.providerCustomerId)) throw new BillingNotSetUpError(account.ownerId);
		if (this.#status(account) === 'suspended') throw new BillingNotSetUpError(account.ownerId, `Billing is suspended for ${account.ownerId}.`);
		if (!account.complimentary) this.#requireProvider(account.ownerId);
		const bucket = Object.hasOwn(this.config.credits, input.bucket) ? this.config.credits[input.bucket] : undefined;
		const pack = bucket && Object.hasOwn(bucket.packs, input.pack) ? bucket.packs[input.pack] : undefined;
		if (!bucket || !pack) throw new Error(`Credit pack ${input.pack} is not in db3/billing.json credits.${input.bucket}.`);
		// Locked before the price is worked out, so the charge row and the provider charge share the currency that won.
		const currency = account.complimentary ? this.#currency(account) : await this.#lockCurrency(account);
		const amount = amountIn(this.config, pack, currency);
		const charge = BillingCharge.create({
			accountId: account.id, kind: 'credits', idempotencyKey, state: 'pending', amount, currency,
			bucket: input.bucket, wallet: input.wallet, credits: pack.credits, invoiceCustomerId: account.complimentary ? null : account.providerCustomerId,
			lines: [{ price: input.pack, label: `${bucket.label}: ${pack.credits}`, quantity: 1, unit: 'use', amount }],
		});
		await charge.save();
		return charge;
	}

	/** Collects an admitted purchase and commits the result before exposing funded credits. */
	async #collectPack(account: BillingAccount, charge: BillingCharge, ipAddress?: string) {
		if (charge.state === 'pending' && !charge.payUrl) {
			const result = charge.invoiceCustomerId === null ? complimentary(charge) : await this.#requireProvider(account.ownerId).chargeOnce({
				customerId: charge.invoiceCustomerId, currency: charge.currency, amount: charge.amount,
				description: charge.lines![0]!.label, idempotencyKey: charge.idempotencyKey,
				risk: { accountId: account.id, accountCreatedAt: account.createdAt, ipAddress },
				...(charge.providerId ? { providerId: charge.providerId } : {}),
				/** Checkpoints the Stripe draft before any subsequent payment request. */
				bindDraft: reference => this.#bindInvoiceDraft(charge.id, reference),
			});
			await this.#invoiceResult(charge, result);
			charge = await BillingCharge.findOrFail(charge.id);
		}
		const status: BillingChargeStatus = charge.state === 'paid' || charge.state === 'pending' ? charge.state : 'failed';
		return { status, ...(charge.payUrl && (charge.state === 'pending' || charge.state === 'failed') ? { payUrl: charge.payUrl } : {}) };
	}

	async previewInvoice(ownerId: string): Promise<BillingInvoicePreview> {
		const now = this.#now();
		const period = { start: monthStart(now), end: now };
		const account = await BillingAccount.where('ownerId', ownerId).first();
		const currency = account ? this.#currency(account) : this.config.currency;
		const lines = account ? usageInvoiceLines(this.config, currency, period, await this.#spans(account.id), await this.#uses(account.id)) : [];
		return { period, lines, amount: lines.reduce((sum, line) => sum + line.amount, 0), currency };
	}

	async invoices(ownerId: string, options: { limit?: number } = {}): Promise<BillingInvoiceSummary[]> {
		const account = await BillingAccount.where('ownerId', ownerId).first();
		if (!account) return [];
		const charges = await BillingCharge.where('accountId', account.id).orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(Math.min(options.limit ?? 24, 100)).all();
		return charges.map(charge => ({
			id: charge.id, kind: charge.kind, state: charge.state, amount: charge.amount, currency: charge.currency,
			periodStart: charge.periodStart, lines: charge.kind === 'invoice' ? charge.lines ?? [] : [], bucket: charge.bucket, wallet: charge.wallet || null, credits: charge.credits,
			payUrl: charge.state === 'paid' ? null : charge.payUrl, complimentary: Boolean(charge.providerId?.startsWith('complimentary:')),
			paidAt: charge.paidAt, createdAt: charge.createdAt,
		}));
	}

	async invoicePeriod(period: BillingPeriod): Promise<{ invoiced: number; failed: number }> {
		if (period.end <= period.start) throw new Error('Billing period must have a positive duration.');
		const month = period.start.toISOString().slice(0, 7);
		const ids = new Set<string>();
		for (const span of await BillingUsageRecord.query().where('startedAt', '<', period.end).all()) {
			if (!span.endedAt || span.endedAt > period.start) ids.add(span.accountId);
		}
		for (const use of await BillingUseRecord.query().where('at', '>=', period.start).where('at', '<', period.end).all()) ids.add(use.accountId);
		const monthStart = new Date(`${month}-01T00:00:00Z`);
		const nextMonth = new Date(monthStart);
		nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
		for (const pending of await BillingCharge.where('kind', 'invoice').where('state', 'pending')
			.where('periodStart', '>=', monthStart).where('periodStart', '<', nextMonth).all()) ids.add(pending.accountId);
		let invoiced = 0;
		let failed = 0;
		for (const accountId of ids) {
			const key = `invoice:${accountId}:${month}`;
			// Freeze the lines and customer together. A second close must neither duplicate the invoice nor change the route after an uncertain attempt.
			const issued = await this.#locked(accountId, async () => {
				const account = await BillingAccount.findOrFail(accountId);
				let charge = await BillingCharge.where('idempotencyKey', key).first();
				if (charge && charge.state !== 'pending') return null;
				if (!charge) {
					// Fixed before the charge row, so the row and the provider invoice share one currency.
					const currency = account.complimentary || !account.providerCustomerId ? this.#currency(account) : await this.#lockCurrency(account);
					const lines = usageInvoiceLines(this.config, currency, period, await this.#spans(accountId), await this.#uses(accountId));
					const amount = lines.reduce((sum, line) => sum + line.amount, 0);
					if (amount === 0) return null;
					charge = BillingCharge.create({ accountId, kind: 'invoice', idempotencyKey: key, state: 'pending', amount, currency, periodStart: period.start, lines });
					await charge.save();
				}
				if (!charge.invoiceCustomerId) {
					if (account.complimentary && !charge.providerId) {
						await this.#chargeResult(charge, complimentary(charge));
						return { status: 'paid' } as const;
					}
					if (!account.providerCustomerId) {
						await this.#chargeResult(charge, { providerId: `none:${charge.id}`, status: 'failed' }, 'no saved card');
						return { status: 'failed' } as const;
					}
					charge.invoiceCustomerId = account.providerCustomerId;
					await charge.save();
				}
				return { account, charge, customerId: charge.invoiceCustomerId };
			});
			if (!issued) continue;
			if ('status' in issued) {
				if (issued.status === 'failed') failed++;
				else invoiced++;
				continue;
			}
			const { account, charge, customerId } = issued;
			const result = await this.#requireProvider(account.ownerId).chargeInvoice({
				customerId, currency: charge.currency, lines: charge.lines ?? [],
				description: `Usage for ${month}`, idempotencyKey: key,
				risk: { accountId: account.id, accountCreatedAt: account.createdAt },
				...(charge.providerId ? { providerId: charge.providerId } : {}),
				/** Stores a new Stripe draft before it can gain line items or receive a payment attempt. */
				bindDraft: providerId => this.#bindInvoiceDraft(charge.id, providerId),
			});
			await this.#invoiceResult(charge, result);
			if (result.status === 'failed') failed++;
			else invoiced++;
		}
		return { invoiced, failed };
	}

	/** Protects the first draft reference when two closes race or a previous close is retried. */
	async #bindInvoiceDraft(id: string, providerId: string): Promise<void> {
		if (!providerId.trim() || providerId.length > 255) throw new Error('Invalid provider invoice reference.');
		await BillingCharge.where('id', id).whereNull('providerId').patch({ providerId });
		const current = await BillingCharge.findOrFail(id);
		if (current.providerId !== providerId) throw new Error('Provider changed the reference of an existing invoice.');
	}

	/** Saves a verified delivery before applying or redelivering its stored event. */
	async handleWebhook(rawBody: Buffer, signature: string, verify?: BillingWebhookVerifier): Promise<void> {
		const provider = verify ? undefined : this.#requireProvider('webhook');
		const delivery = verify?.authenticate?.(rawBody, signature) ?? provider?.authenticateWebhook?.(rawBody, signature);
		let event: BillingProviderEvent;
		if (delivery) {
			if (typeof delivery.eventId !== 'string' || !delivery.eventId.trim() || delivery.eventId.length > 255) throw new BillingWebhookPayloadError();
			const saved = await BillingEventRecord.where('eventId', delivery.eventId).first();
			if (saved) return this.#applyStoredWebhook(saved);
			event = await delivery.resolve();
			if (event.eventId !== delivery.eventId) throw new BillingWebhookPayloadError();
		} else {
			event = verify ? await verify(rawBody, signature) : await provider!.parseWebhook(rawBody, signature);
		}
		await this.#acceptWebhook(event);
	}

	/** Persists a normalised event before applying its receipt. */
	async #acceptWebhook(event: BillingProviderEvent): Promise<void> {
		let record = await BillingEventRecord.where('eventId', event.eventId).first();
		if (record?.processedAt) return;
		if (!record) {
			record = BillingEventRecord.create({ eventId: event.eventId, type: event.type, event });
			try {
				await record.save();
			} catch (error) {
				record = await BillingEventRecord.where('eventId', event.eventId).first();
				if (!record) throw error;
				if (record.processedAt) return;
			}
		}
		await this.#applyStoredWebhook(record);
	}

	/** Retries the original normalized event after the caller resolves a transient failure. */
	async replayWebhook(eventId: string): Promise<void> {
		return this.#applyStoredWebhook(await BillingEventRecord.where('eventId', eventId).firstOrFail());
	}

	/** Applies the saved receipt and keeps processing failures available for redelivery. */
	async #applyStoredWebhook(record: BillingEventRecord): Promise<void> {
		if (record.processedAt) return;
		const event = record.event;
		try {
			if (event.type === 'checkout.paid' && 'plan' in event.purchase) {
				await this.#applyStoredPlan(record.eventId, event, event.purchase.plan);
				return;
			}
			// The card, charge or pack grants and processed mark must commit together before duplicate delivery.
			const savedOwner = await BillingEventRecord.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
				const saved = await BillingEventRecord.where('eventId', record.eventId).forUpdate().firstOrFail();
				if (!saved.processedAt) return this.#applyAndMarkWebhook(saved);
			}));
			if (savedOwner) this.#wakeBillingWaiters(savedOwner);
		} catch (error) {
			const reason = error instanceof BillingWebhookPendingError ? 'invoice_unbound' : 'apply_failed';
			await BillingEventRecord.where('eventId', record.eventId).whereNull('processedAt').patch({ error: reason });
			throw error;
		}
	}

	/** Marks success after applying the saved event and returns the owner to notify after commit. */
	async #applyAndMarkWebhook(record: BillingEventRecord) {
		const savedOwner = await this.#applyEvent(record.event, true);
		record.processedAt = this.#now();
		record.error = null;
		await record.save();
		return savedOwner;
	}

	/** Applies one verified provider event. Public so stored events can be replayed. */
	async applyEvent(event: BillingProviderEvent): Promise<void> {
		if (event.type === 'checkout.paid' && 'plan' in event.purchase) {
			return this.#acceptWebhook(event);
		}
		await this.#applyEvent(event, false);
	}

	/** Matches the provider customer and takes the account lock inside a durable receipt transaction. */
	async #applyEvent(event: BillingProviderEvent, durable: boolean): Promise<string | void> {
		if (event.type === 'ignored') return;
		const accounts = BillingAccount.where('providerCustomerId', event.customerId);
		const account = await (durable ? accounts.forUpdate() : accounts).first();
		if (!account) return;
		if (event.type === 'card.saved') {
			await this.#saveCard(account, event.card);
			if (durable) return account.ownerId;
			return this.#wakeBillingWaiters(account.ownerId);
		}
		if (event.type === 'checkout.paid') return this.#checkoutPaid(account, event, durable);
		if (event.type === 'card.removed') {
			Object.assign(account, { cardBrand: null, cardLast4: null, cardExpMonth: null, cardExpYear: null, cardFingerprint: null, cardCountry: null });
			await account.save();
			return;
		}
		const matching = BillingCharge.where('accountId', account.id).where('providerId', event.providerId);
		const charge = await (durable ? matching.forUpdate() : matching).first();
		if (!charge) {
			if (durable && await BillingCharge.where('accountId', account.id)
				.where('invoiceCustomerId', event.customerId).where('state', 'pending').whereNull('providerId').forUpdate().first()) {
				throw new BillingWebhookPendingError();
			}
			return;
		}
		if (charge.kind === 'invoice' && (event.type === 'charge.paid' || event.type === 'charge.failed')) {
			return this.#invoiceResult(charge, { providerId: event.providerId, status: event.type === 'charge.paid' ? 'paid' : 'failed' }, event.type === 'charge.failed' ? event.reason : undefined);
		}
		if (event.type === 'charge.paid') return this.#markPaid(charge, account);
		if (event.type === 'charge.failed') return this.#markFailed(charge, account, event.reason);
		if (charge.kind === 'invoice') {
			// Keep the adjusted invoice and account hold atomic with other outcomes for this owner.
			return this.#locked(account.id, async () => this.#reverseCharge(
				await BillingCharge.findOrFail(charge.id), await BillingAccount.findOrFail(account.id), event.type,
			));
		}
		await this.#reverseCharge(charge, account, event.type);
	}

	/** Persists only the card display and provider identity fields on the billing account. */
	async #saveCard(account: BillingAccount, card: BillingCard) {
		Object.assign(account, {
			cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.expMonth, cardExpYear: card.expYear,
			cardFingerprint: card.fingerprint, cardCountry: card.country,
		});
		if (account.status === 'none') account.status = 'active';
		await account.save();
	}

	/** Signals waiters once the saved account state is visible to their read. */
	#wakeBillingWaiters(ownerId: string) {
		for (const wake of [...(this.#waiters.get(ownerId) ?? [])]) wake();
	}

	/** Records a paid pack and its separate promotion grant for future reversals. */
	async #checkoutPaid(account: BillingAccount, event: Extract<BillingProviderEvent, { type: 'checkout.paid' }>, durable: boolean): Promise<string | void> {
		const { purchase } = event;
		if ('plan' in purchase) throw new BillingWebhookPayloadError();
		const idempotencyKey = `checkout:${event.checkoutId}`;
		let charge = await BillingCharge.where('idempotencyKey', idempotencyKey).first();
		if (charge && (charge.accountId !== account.id || charge.providerId !== event.providerId)) {
			throw new BillingWebhookPayloadError();
		}
		const paidPack = charge?.state === 'paid';
		if (charge && !paidPack && charge.state !== 'pending') return;
		if (!charge) {
			charge = BillingCharge.create({
				accountId: account.id, kind: 'credits', idempotencyKey, state: 'pending', amount: event.amount, currency: this.#currency(account),
				bucket: purchase.bucket, wallet: purchase.wallet, credits: purchase.credits, providerId: event.providerId,
			});
			await charge.save();
		}
		if (paidPack && charge.bucket && charge.credits) {
			// Older receipts could mark a charge paid before its credit grant was written.
			await this.credits.grantPaidPack(account, { bucket: charge.bucket, wallet: charge.wallet, credits: charge.credits, chargeId: charge.id });
		} else {
			await this.#markPaid(charge, account);
		}
		if (event.card && !paidPack) {
			await this.#saveCard(account, event.card);
			if (!durable) this.#wakeBillingWaiters(account.ownerId);
		}
		const ref = { ownerId: account.ownerId, ...(purchase.wallet ? { wallet: purchase.wallet } : {}), bucket: purchase.bucket };
		if (event.bonusCredits > 0) await this.credits.grant({ ...ref, credits: event.bonusCredits, key: `coupon:${charge.id}`, source: 'coupon' });
		await this.#replayEarlyReversals(event.providerId, event.customerId);
		if (durable && event.card && !paidPack) return account.ownerId;
	}

	/** Commits plan activation before invoking app listeners and keeps failed notifications available for replay. */
	async #applyStoredPlan(eventId: string, event: Extract<BillingProviderEvent, { type: 'checkout.paid' }>, key: string): Promise<void> {
		// The prepaid invoice, recurring price, card and wallet grants must land together before any listener runs.
		const applied = await BillingEventRecord.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const record = await BillingEventRecord.where('eventId', eventId).forUpdate().firstOrFail();
			if (record.processedAt) return;
			const account = await BillingAccount.where('providerCustomerId', event.customerId).forUpdate().first();
			if (account) {
				const charge = await this.#activatePlan(account, event, key);
			if (!charge.planNotifiedAt && this.#planListeners.size > 0) return { chargeId: charge.id, ownerId: account.ownerId };
				if (!charge.planNotifiedAt) {
					charge.planNotifiedAt = this.#now();
					await charge.save();
				}
			}
			record.processedAt = this.#now();
			record.error = null;
			await record.save();
			if (account) return { ownerId: account.ownerId };
		}));
		if (!applied) return;
		if (event.card) this.#wakeBillingWaiters(applied.ownerId);
		if (!applied.chargeId) return;
		const chargeId = applied.chargeId;
		for (const listener of this.#planListeners) await listener({ ownerId: applied.ownerId, plan: key });
		// A completed notification acknowledges both this checkout and its delivery before another replay can observe either.
		await BillingEventRecord.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const record = await BillingEventRecord.where('eventId', eventId).forUpdate().firstOrFail();
			const now = this.#now();
			await BillingCharge.where('id', chargeId).whereNull('planNotifiedAt').patch({ planNotifiedAt: now });
			record.processedAt ??= now;
			record.error = null;
			await record.save();
		}));
	}

	/** Applies a previously unpaid Checkout once while its account is locked. */
	async #activatePlan(account: BillingAccount, event: Extract<BillingProviderEvent, { type: 'checkout.paid' }>, key: string): Promise<BillingCharge> {
		const idempotencyKey = `checkout:${event.checkoutId}`;
		let charge = await BillingCharge.where('idempotencyKey', idempotencyKey).first();
		if (charge && (charge.kind !== 'invoice' || charge.accountId !== account.id || charge.providerId !== event.providerId)) {
			throw new BillingWebhookPayloadError();
		}
		if (charge && charge.state !== 'pending') return charge;
		const plan = this.#plan(key);
		const paid = charge?.periodStart ?? this.#now();
		if (!charge) {
			charge = BillingCharge.create({
				accountId: account.id, kind: 'invoice', idempotencyKey, state: 'pending', amount: event.amount, currency: this.#currency(account),
				periodStart: paid, providerId: event.providerId, invoiceCustomerId: event.customerId,
				lines: [{ price: plan.price, label: `${plan.label}: first month`, quantity: 1, unit: 'month', amount: event.amount }],
			});
			await charge.save();
		}
		await this.#markPaid(charge, account);
		if (event.card) await this.#saveCard(account, event.card);
		else if (account.status === 'none') {
			account.status = 'active';
			await account.save();
		}
		const lastDay = new Date(Date.UTC(paid.getUTCFullYear(), paid.getUTCMonth() + 2, 0)).getUTCDate();
		const billFrom = new Date(Date.UTC(paid.getUTCFullYear(), paid.getUTCMonth() + 1, Math.min(paid.getUTCDate(), lastDay), paid.getUTCHours(), paid.getUTCMinutes()));
		await this.setPlan({ ownerId: account.ownerId, plan: key, billFrom });
		const bucket = Object.keys(plan.credits)[0];
		if (event.bonusCredits > 0 && bucket) await this.credits.grant({
			ownerId: account.ownerId, bucket, credits: event.bonusCredits, key: `coupon:${charge.id}`, source: 'coupon',
		});
		await this.#replayEarlyReversals(event.providerId, event.customerId);
		return charge;
	}

	/**
	 * Providers do not promise event order, so a refund, dispute or fraud warning can arrive before
	 * the checkout it reverses; it found no charge then. Applies those again now the charge exists.
	 */
	async #replayEarlyReversals(providerId: string, customerId: string) {
		const since = new Date(this.#now().getTime() - 90 * DAY);
		const early = await BillingEventRecord.where('createdAt', '>=', since).whereIn('type', ['charge.refunded', 'charge.disputed', 'charge.fraud_warning']).orderBy('createdAt').all();
		for (const record of early) {
			if ('providerId' in record.event && record.event.providerId === providerId && record.event.customerId === customerId) await this.applyEvent(record.event);
		}
	}

	async #chargeResult(charge: BillingCharge, result: { providerId: string; status: 'paid' | 'pending' | 'failed'; payUrl?: string }, reason?: string) {
		charge.providerId = result.providerId;
		charge.payUrl = result.payUrl ?? null;
		await charge.save();
		const account = await BillingAccount.findOrFail(charge.accountId);
		if (result.status === 'paid') await this.#markPaid(charge, account);
		if (result.status === 'failed') await this.#markFailed(charge, account, reason ?? 'declined');
	}

	/** Records an invoice outcome with its account status and keeps a stale response from replacing a confirmed payment. */
	async #invoiceResult(charge: BillingCharge, result: Awaited<ReturnType<BillingProvider['chargeInvoice']>>, reason?: string) {
		// A saved paid result and the account's overdue state must commit together, ahead of any later stale outcome.
		await this.#locked(charge.accountId, async () => {
			const fresh = await BillingCharge.findOrFail(charge.id);
			if (fresh.providerId && fresh.providerId !== result.providerId) throw new Error('Provider changed the reference of an existing invoice.');
			if (fresh.state === 'failed' && result.status !== 'paid') {
				// A decline webhook can save the state before collection receives the hosted payment URL.
				if (result.payUrl) {
					fresh.payUrl = result.payUrl;
					await fresh.save();
				}
				return;
			}
			if (fresh.state !== 'pending' && fresh.state !== 'failed') return;
			await this.#chargeResult(fresh, { ...result, payUrl: result.payUrl ?? fresh.payUrl ?? undefined }, reason);
		});
	}

	async #markPaid(charge: BillingCharge, account: BillingAccount) {
		if (charge.state === 'paid' || charge.state === 'refunded' || charge.state === 'disputed') return;
		charge.state = 'paid';
		charge.paidAt = this.#now();
		charge.failureReason = null;
		await charge.save();
		if (charge.kind === 'credits' && charge.bucket && charge.credits) await this.credits.grantPaidPack(account, { wallet: charge.wallet || null, bucket: charge.bucket, credits: charge.credits, chargeId: charge.id });
		if (charge.kind === 'invoice') {
			account.firstPaidAt ??= charge.paidAt;
			const unpaid = await BillingCharge.where('accountId', account.id).where('kind', 'invoice').where('state', 'failed').count();
			if (unpaid === 0 && account.status === 'past_due') {
				account.status = 'active';
				account.pastDueSince = null;
			}
			await account.save();
		}
	}

	async #markFailed(charge: BillingCharge, account: BillingAccount, reason: string) {
		if (charge.state !== 'pending' && charge.state !== 'failed') return;
		charge.state = 'failed';
		charge.failureReason = reason.slice(0, 255);
		await charge.save();
		if (charge.kind === 'invoice' && account.status === 'active') {
			account.status = 'past_due';
			account.pastDueSince = this.#now();
			await account.save();
		}
	}

	/** Applies a verified reversal and suspends admission for a dispute or fraud warning. */
	async #reverseCharge(charge: BillingCharge, account: BillingAccount, type: 'charge.refunded' | 'charge.disputed' | 'charge.fraud_warning') {
		await this.#reverse(charge, account, type === 'charge.refunded' ? 'refunded' : 'disputed');
		if (type !== 'charge.refunded') {
			account.status = 'suspended';
			account.suspendedReason = type === 'charge.disputed' ? 'dispute' : 'fraud_warning';
			await account.save();
		}
	}

	async #reverse(charge: BillingCharge, account: BillingAccount, state: 'refunded' | 'disputed') {
		const wasPaid = charge.state === 'paid';
		charge.state = state;
		await charge.save();
		if (wasPaid && charge.kind === 'credits') await this.credits.reversePack(account, charge.id);
	}

	async #customer(ownerId: string, name: string, email: string): Promise<{ account: BillingAccount; customerId: string }> {
		const account = await this.#account(ownerId);
		if (account.providerCustomerId) return { account, customerId: account.providerCustomerId };
		const { customerId } = await this.#requireProvider(ownerId).createCustomer({ accountId: account.id, name, email, idempotencyKey: `customer:${account.id}` });
		await BillingAccount.where('id', account.id).whereNull('providerCustomerId').patch({ providerCustomerId: customerId });
		const saved = await BillingAccount.findOrFail(account.id);
		if (!saved.providerCustomerId) throw new BillingNotSetUpError(ownerId);
		return { account: saved, customerId: saved.providerCustomerId };
	}

	async #account(ownerId: string): Promise<BillingAccount> {
		const existing = await BillingAccount.where('ownerId', ownerId).first();
		if (existing) return existing;
		try {
			const account = BillingAccount.create({ ownerId, status: 'none' });
			await account.save();
			return account;
		} catch (error) {
			const raced = await BillingAccount.where('ownerId', ownerId).first();
			if (raced) return raced;
			throw error;
		}
	}

	async #locked<T>(accountId: string, callback: () => Promise<T>): Promise<T> {
		return BillingAccount.getDb().transaction((transaction) => ActiveRecord.withDb(transaction, async () => {
			await BillingAccount.where('id', accountId).forUpdate().firstOrFail();
			return callback();
		}));
	}

	async #total(account: BillingAccount, period: BillingPeriod): Promise<number> {
		const lines = usageInvoiceLines(this.config, this.#currency(account), period, await this.#spans(account.id), await this.#uses(account.id));
		return lines.reduce((sum, line) => sum + line.amount, 0);
	}

	async #spans(accountId: string): Promise<BillingUsageSpan[]> {
		return (await BillingUsageRecord.where('accountId', accountId).all()).map(({ resourceId, price, startedAt, endedAt }) => ({ resourceId, price, startedAt, endedAt }));
	}

	async #uses(accountId: string): Promise<BillingUse[]> {
		return (await BillingUseRecord.where('accountId', accountId).all()).map(({ key, price, quantity, at }) => ({ key, price, quantity, at }));
	}

	#status(account: BillingAccount): BillingAccountStatus {
		if (account.status !== 'past_due') return account.status;
		const ends = this.#graceEndsAt(account);
		return ends && ends <= this.#now() ? 'suspended' : 'past_due';
	}

	#graceEndsAt(account: BillingAccount): Date | null {
		return account.status === 'past_due' && account.pastDueSince ? new Date(account.pastDueSince.getTime() + this.config.graceDays * DAY) : null;
	}

	#spendLimit(account: BillingAccount): number | null {
		if (account.spendLimit !== null && account.spendLimit !== undefined) return account.spendLimit;
		return account.firstPaidAt ? null : convertAmount(this.config, this.config.newAccountSpendLimit, this.#currency(account));
	}

	/** What the account pays in; a currency removed from the config is still reported, and amounts in it then fail loudly. */
	#currency(account: BillingAccount): string {
		return account.currency ?? this.config.currency;
	}

	/** A price from `db3/billing.json` in `currency`. */
	#priceIn(key: string, currency: string): number {
		const price = Object.entries(this.config.prices).find(([name]) => name === key)?.[1];
		if (!price) throw new Error(`Billing price ${key} is not in db3/billing.json.`);
		return amountIn(this.config, price, currency);
	}

	/** Whether any charge of the account was sent to the provider (not paid at $0 or failed for want of a card). */
	async #sentToProvider(account: BillingAccount): Promise<boolean> {
		const charges = await BillingCharge.where('accountId', account.id).whereNotNull('providerId').all();
		return charges.some(({ providerId = '' }) => !providerId?.startsWith('complimentary:') && !providerId?.startsWith('none:'));
	}

	/**
	 * Fixes the currency before anything reaches the provider, which keeps one currency per customer.
	 * Writes the resolved code too, so a later change of the main currency leaves the account as it was.
	 */
	async #lockCurrency(account: BillingAccount): Promise<string> {
		const currency = this.#currency(account);
		if (account.currencyLockedAt) return currency;
		await BillingAccount.where('id', account.id).whereNull('currencyLockedAt').patch({ currency, currencyLockedAt: this.#now() });
		const fresh = await BillingAccount.findOrFail(account.id);
		Object.assign(account, { currency: fresh.currency, currencyLockedAt: fresh.currencyLockedAt });
		return this.#currency(account);
	}

	/** A plan from db3/billing.json, or an error naming it. */
	#plan(id: string): BillingPlan {
		const plan = Object.entries(this.config.plans).find(([name]) => name === id)?.[1];
		if (!plan) throw new Error(`Plan ${id} is not in db3/billing.json plans.`);
		return plan;
	}

	#requireProvider(ownerId: string): BillingProvider {
		if (!this.#provider) throw new BillingNotSetUpError(ownerId, 'No billing provider is configured; pass billing.provider to App.');
		return this.#provider;
	}
}

/** A charge on a complimentary account: paid at once, with no provider object behind it. */
function complimentary(charge: BillingCharge) {
	return { providerId: `complimentary:${charge.id}`, status: 'paid' as const };
}

/** Normalizes a reported event to the metering tables' UTC second precision. */
function meterTime(date: Date): Date {
	return new Date(Math.floor(date.getTime() / 1000) * 1000);
}

function monthStart(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function nextMonth(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}
