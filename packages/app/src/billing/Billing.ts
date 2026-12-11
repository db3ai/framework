import { randomUUID } from 'node:crypto';
import { ActiveRecord } from '../db';
import type {
	BillingAccountStatus,
	BillingAccountSummary,
	BillingCard,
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
} from './contracts';
import { amountIn, convertAmount, currencyForCountry } from './billingAmounts';
import { BillingCurrencyLockedError, BillingNotSetUpError } from './BillingErrors';
import { Credits } from './Credits';
import { BillingAccount, BillingCharge, BillingEventRecord, BillingUsageRecord, BillingUseRecord } from './models';
import { usageInvoiceLines } from './usageInvoiceLines';

const DAY = 86_400_000;
/** The usage resource a plan's monthly price runs on. */
const PLAN_RESOURCE = 'plan';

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
		for (const wake of [...(this.#waiters.get(account.ownerId) ?? [])]) wake();
	}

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
		const previous = account.plan && Object.hasOwn(this.config.plans, account.plan) ? this.config.plans[account.plan] : null;
		if (plan) await this.startUsage({ ownerId: input.ownerId, resourceId: PLAN_RESOURCE, price: plan.price, ...(input.billFrom ? { at: input.billFrom } : {}) });
		else await this.stopUsage({ ownerId: input.ownerId, resourceId: PLAN_RESOURCE });
		for (const bucket of new Set([...Object.keys(previous?.credits ?? {}), ...Object.keys(plan?.credits ?? {})])) {
			const credits = plan && Object.hasOwn(plan.credits, bucket) ? plan.credits[bucket] : 0;
			await this.credits.setAllowance({ ownerId: input.ownerId, bucket, allowance: credits > 0 ? { credits } : null });
		}
		const fresh = await BillingAccount.findOrFail(account.id);
		fresh.plan = input.plan;
		await fresh.save();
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

	async startUsage(input: { ownerId: string; resourceId: string; price: string; at?: Date }): Promise<void> {
		const price = this.config.prices[input.price];
		if (!price || price.per === 'use') throw new Error(`Billing price ${input.price} must be a month or day price in db3/billing.json.`);
		const at = input.at ?? this.#now();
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
		await BillingUsageRecord.where('accountId', account.id).where('resourceId', input.resourceId).whereNull('endedAt').patch({ endedAt: input.at ?? this.#now() });
	}

	async recordUse(input: { ownerId: string; key: string; price: string; quantity?: number; at?: Date }): Promise<void> {
		if (this.config.prices[input.price]?.per !== 'use') throw new Error(`Billing price ${input.price} must be a use price in db3/billing.json.`);
		const account = await this.#account(input.ownerId);
		if (await BillingUseRecord.where('key', input.key).first()) return;
		try {
			await BillingUseRecord.create({ accountId: account.id, key: input.key, price: input.price, quantity: input.quantity ?? 1, at: input.at ?? this.#now() }).save();
		} catch (error) {
			if (!(await BillingUseRecord.where('key', input.key).first())) throw error;
		}
	}

	async #buyPack(account: BillingAccount, input: { wallet: string | null; bucket: string; pack: string; ipAddress?: string }) {
		const pack = this.config.credits[input.bucket].packs[input.pack];
		if (!account.complimentary && (!account.cardLast4 || !account.providerCustomerId)) throw new BillingNotSetUpError(account.ownerId);
		if (this.#status(account) === 'suspended') throw new BillingNotSetUpError(account.ownerId, `Billing is suspended for ${account.ownerId}.`);
		// Locked before the price is worked out, so the charge row and the provider charge share the currency that won.
		const currency = account.complimentary ? this.#currency(account) : await this.#lockCurrency(account);
		const amount = amountIn(this.config, pack, currency);
		const charge = BillingCharge.create({
			accountId: account.id, kind: 'credits', idempotencyKey: `credits:${randomUUID()}`, state: 'pending',
			amount, currency, bucket: input.bucket, wallet: input.wallet, credits: pack.credits,
		});
		await charge.save();
		if (account.complimentary) {
			await this.#chargeResult(charge, complimentary(charge));
			return { status: 'paid' as const };
		}
		const customerId = account.providerCustomerId;
		if (!customerId) throw new BillingNotSetUpError(account.ownerId);
		const result = await this.#requireProvider(account.ownerId).chargeOnce({
			customerId, currency, amount,
			description: `${this.config.credits[input.bucket]!.label}: ${pack.credits}`, idempotencyKey: charge.idempotencyKey,
			risk: { accountId: account.id, accountCreatedAt: account.createdAt, ipAddress: input.ipAddress },
		});
		await this.#chargeResult(charge, result);
		return { status: result.status, ...(result.payUrl ? { payUrl: result.payUrl } : {}) };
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
			periodStart: charge.periodStart, lines: charge.lines ?? [], bucket: charge.bucket, wallet: charge.wallet || null, credits: charge.credits,
			payUrl: charge.state === 'paid' ? null : charge.payUrl, complimentary: Boolean(charge.providerId?.startsWith('complimentary:')),
			paidAt: charge.paidAt, createdAt: charge.createdAt,
		}));
	}

	async invoicePeriod(period: BillingPeriod): Promise<{ invoiced: number; failed: number }> {
		const month = period.start.toISOString().slice(0, 7);
		const ids = new Set<string>();
		for (const span of await BillingUsageRecord.query().where('startedAt', '<', period.end).all()) {
			if (!span.endedAt || span.endedAt > period.start) ids.add(span.accountId);
		}
		for (const use of await BillingUseRecord.query().where('at', '>=', period.start).where('at', '<', period.end).all()) ids.add(use.accountId);
		let invoiced = 0;
		let failed = 0;
		for (const accountId of ids) {
			const account = await BillingAccount.findOrFail(accountId);
			const key = `invoice:${account.id}:${month}`;
			let charge = await BillingCharge.where('idempotencyKey', key).first();
			if (charge && charge.state !== 'pending') continue;
			if (!charge) {
				// Fixed before the charge row, so the row and the provider invoice share one currency.
				const currency = account.complimentary || !account.providerCustomerId ? this.#currency(account) : await this.#lockCurrency(account);
				const lines = usageInvoiceLines(this.config, currency, period, await this.#spans(account.id), await this.#uses(account.id));
				const amount = lines.reduce((sum, line) => sum + line.amount, 0);
				if (amount === 0) continue;
				charge = BillingCharge.create({ accountId: account.id, kind: 'invoice', idempotencyKey: key, state: 'pending', amount, currency, periodStart: period.start, lines });
				await charge.save();
			}
			// A charge already sent to the provider stays tracked there; only unsent ones are settled at $0.
			if (account.complimentary && !charge.providerId) {
				await this.#chargeResult(charge, complimentary(charge));
				invoiced++;
				continue;
			}
			if (!account.providerCustomerId) {
				await this.#chargeResult(charge, { providerId: `none:${charge.id}`, status: 'failed' }, 'no saved card');
				failed++;
				continue;
			}
			const result = await this.#requireProvider(account.ownerId).chargeInvoice({
				customerId: account.providerCustomerId, currency: charge.currency, lines: charge.lines ?? [],
				description: `Usage for ${month}`, idempotencyKey: key,
				risk: { accountId: account.id, accountCreatedAt: account.createdAt },
			});
			await this.#chargeResult(charge, result);
			if (result.status === 'failed') failed++;
			else invoiced++;
		}
		return { invoiced, failed };
	}

	async handleWebhook(rawBody: Buffer, signature: string): Promise<void> {
		const event = await this.#requireProvider('webhook').parseWebhook(rawBody, signature);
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
		try {
			await this.applyEvent(event);
			record.processedAt = this.#now();
			record.error = null;
		} catch (error) {
			record.error = String((error as Error)?.message ?? error).slice(0, 1000);
			await record.save();
			throw error;
		}
		await record.save();
	}

	/** Applies one verified provider event. Public so stored events can be replayed. */
	async applyEvent(event: BillingProviderEvent): Promise<void> {
		if (event.type === 'ignored') return;
		const account = await BillingAccount.where('providerCustomerId', event.customerId).first();
		if (!account) return;
		if (event.type === 'card.saved') return this.#saveCard(account, event.card);
		if (event.type === 'checkout.paid') return this.#checkoutPaid(account, event);
		if (event.type === 'card.removed') {
			Object.assign(account, { cardBrand: null, cardLast4: null, cardExpMonth: null, cardExpYear: null, cardFingerprint: null, cardCountry: null });
			await account.save();
			return;
		}
		const charge = await BillingCharge.where('providerId', event.providerId).first();
		if (!charge) return;
		if (event.type === 'charge.paid') return this.#markPaid(charge, account);
		if (event.type === 'charge.failed') return this.#markFailed(charge, account, event.reason);
		await this.#reverse(charge, account, event.type === 'charge.refunded' ? 'refunded' : 'disputed');
		if (event.type !== 'charge.refunded') {
			account.status = 'suspended';
			account.suspendedReason = event.type === 'charge.disputed' ? 'dispute' : 'fraud_warning';
			await account.save();
		}
	}

	async #saveCard(account: BillingAccount, card: BillingCard) {
		Object.assign(account, {
			cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.expMonth, cardExpYear: card.expYear,
			cardFingerprint: card.fingerprint, cardCountry: card.country,
		});
		if (account.status === 'none') account.status = 'active';
		await account.save();
		for (const wake of [...(this.#waiters.get(account.ownerId) ?? [])]) wake();
	}

	/**
	 * Records the paid checkout as a charge (refunds and disputes find it by provider id), then grants
	 * the pack, or starts the plan billed from a month on, since that month is paid.
	 */
	async #checkoutPaid(account: BillingAccount, event: Extract<BillingProviderEvent, { type: 'checkout.paid' }>) {
		const { purchase } = event;
		const idempotencyKey = `checkout:${event.checkoutId}`;
		let charge = await BillingCharge.where('idempotencyKey', idempotencyKey).first();
		if (!charge) {
			const paid = this.#now();
			charge = 'plan' in purchase
				? BillingCharge.create({
					accountId: account.id, kind: 'invoice', idempotencyKey, state: 'pending', amount: event.amount, currency: this.#currency(account),
					periodStart: paid, providerId: event.providerId,
					lines: [{ price: this.#plan(purchase.plan).price, label: `${this.#plan(purchase.plan).label}: first month`, quantity: 1, unit: 'month', amount: event.amount }],
				})
				: BillingCharge.create({
					accountId: account.id, kind: 'credits', idempotencyKey, state: 'pending', amount: event.amount, currency: this.#currency(account),
					bucket: purchase.bucket, wallet: purchase.wallet, credits: purchase.credits, providerId: event.providerId,
				});
			await charge.save();
		}
		await this.#markPaid(charge, account);
		if (event.card) await this.#saveCard(account, event.card);
		if ('plan' in purchase) {
			// The month runs from when the checkout was first recorded, however often the event is replayed.
			const paid = charge.periodStart ?? this.#now();
			// Same day next month, or that month's last day when it is shorter (31 January -> 28 February).
			const lastDay = new Date(Date.UTC(paid.getUTCFullYear(), paid.getUTCMonth() + 2, 0)).getUTCDate();
			const billFrom = new Date(Date.UTC(paid.getUTCFullYear(), paid.getUTCMonth() + 1, Math.min(paid.getUTCDate(), lastDay), paid.getUTCHours(), paid.getUTCMinutes()));
			// A 100% promotion code saves no card; the account still enters the usual renewal and grace lifecycle.
			if (account.status === 'none') {
				const fresh = await BillingAccount.findOrFail(account.id);
				if (fresh.status === 'none') { fresh.status = 'active'; await fresh.save(); }
			}
			await this.setPlan({ ownerId: account.ownerId, plan: purchase.plan, billFrom });
			const bucket = Object.keys(this.#plan(purchase.plan).credits)[0];
			if (event.bonusCredits > 0 && bucket) await this.credits.grant({ ownerId: account.ownerId, bucket, credits: event.bonusCredits, key: `coupon:${charge.id}`, source: 'coupon' });
			for (const listener of this.#planListeners) await listener({ ownerId: account.ownerId, plan: purchase.plan });
		} else {
			const ref = { ownerId: account.ownerId, ...(purchase.wallet ? { wallet: purchase.wallet } : {}), bucket: purchase.bucket };
			if (event.bonusCredits > 0) await this.credits.grant({ ...ref, credits: event.bonusCredits, key: `coupon:${charge.id}`, source: 'coupon' });
		}
		await this.#replayEarlyReversals(event.providerId);
	}

	/**
	 * Providers do not promise event order, so a refund, dispute or fraud warning can arrive before
	 * the checkout it reverses; it found no charge then. Applies those again now the charge exists.
	 */
	async #replayEarlyReversals(providerId: string) {
		const since = new Date(this.#now().getTime() - 90 * DAY);
		const early = await BillingEventRecord.where('createdAt', '>=', since).whereIn('type', ['charge.refunded', 'charge.disputed', 'charge.fraud_warning']).orderBy('createdAt').all();
		for (const record of early) {
			if ('providerId' in record.event && record.event.providerId === providerId) await this.applyEvent(record.event);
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
		account.providerCustomerId = customerId;
		await account.save();
		return { account, customerId };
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

function monthStart(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function nextMonth(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}
