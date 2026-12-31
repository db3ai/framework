import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '@db3.ai/app';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { BillingAccount, BillingCharge, BillingCurrencyLockedError, billingModels, parseBillingConfig, type BillingProviderEvent } from '@db3.ai/app/billing';
import { billingConfigJson } from './support/billingConfigJson';
import { FakeBillingProvider } from './support/FakeBillingProvider';

let database: GeneratedTestDatabase;
let application: App;
let provider: FakeBillingProvider;
let now: Date;
let events = 0;

const card = { brand: 'visa', last4: '4242', fingerprint: 'fp_1', country: 'GB', expMonth: 12, expYear: 2030 };
const webhook = (event: Omit<BillingProviderEvent, 'eventId'> & { eventId?: string }) =>
	application.billing.handleWebhook(Buffer.from(JSON.stringify({ eventId: `evt_${++events}`, ...event })), 'ok');

/** Saves a card for `ownerId` through the same path as the hosted setup page. */
async function withCard(ownerId: string) {
	await application.billing.cardSetupUrl({ ownerId, name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test/billing' });
	const customerId = provider.calls.filter((call) => call.method === 'createCustomer').at(-1)!.input.accountId;
	await webhook({ type: 'card.saved', customerId: `cus_${customerId}`, card });
	return `cus_${customerId}`;
}

beforeEach(async () => {
	database = await createGeneratedTestDatabase('billing');
	provider = new FakeBillingProvider();
	now = new Date('2026-11-10T12:00:00Z');
	application = new App({ db: database.db, billing: { provider, config: parseBillingConfig(billingConfigJson), now: () => now } });
	await application.db.install(...billingModels);
});

afterEach(async () => {
	try { if (application) await application.close(); } finally { if (database) await database.destroy(); }
});

describe('billing accounts and cards', () => {
	it('has billing only once a card is saved, and applies each provider event once', async () => {
		expect(await application.billing.hasBilling('org_1')).toBe(false);
		const url = await application.billing.cardSetupUrl({ ownerId: 'org_1', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		expect(url).toMatch(/^https:\/\/pay\.test\/setup\/cus_/);
		const customerId = url.split('/').at(-1)!;
		const event = Buffer.from(JSON.stringify({ eventId: 'evt_card', type: 'card.saved', customerId, card }));
		await application.billing.handleWebhook(event, 'ok');
		await application.billing.handleWebhook(event, 'ok');
		expect(await application.billing.hasBilling('org_1')).toBe(true);
		expect((await application.billing.summary('org_1')).card).toEqual({ brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 });
		await application.billing.cardSetupUrl({ ownerId: 'org_1', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		expect(provider.calls.filter((call) => call.method === 'createCustomer')).toHaveLength(1);
		await expect(application.billing.handleWebhook(event, 'forged')).rejects.toThrow('bad signature');
	});
});

describe('buying a pack up front', () => {
	it('records nothing until paid, then grants the pack and coupon credits, saves the card and wakes waiters once', async () => {
		const url = await application.billing.packCheckoutUrl({ ownerId: 'org_1', bucket: 'ai', pack: 'ai-10', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test/apps' });
		const customerId = url.split('/').at(-1)!;
		expect(provider.calls.at(-1)!.input).toMatchObject({ customerId, currency: 'usd', amount: 1000, purchase: { bucket: 'ai', wallet: null, credits: 1000 } });
		expect(await BillingCharge.where('kind', 'credits').all()).toHaveLength(0);
		const waiting = application.billing.waitForBilling('org_1', { timeoutMs: 10_000 });
		const paid = { type: 'checkout.paid', customerId, checkoutId: 'cs_1', providerId: 'in_7', amount: 500, card, purchase: { bucket: 'ai', wallet: null, credits: 1000 }, bonusCredits: 250 } as const;
		await webhook(paid);
		await webhook(paid);
		expect(await waiting).toBe(true);
		expect((await application.billing.credits.balance({ ownerId: 'org_1', bucket: 'ai' })).extra).toBe(1250);
		expect(await BillingCharge.where('providerId', 'in_7').first()).toMatchObject({ kind: 'credits', state: 'paid', amount: 500, credits: 1000 });
		await webhook({ type: 'charge.refunded', customerId, providerId: 'in_7', amount: 500 });
		expect((await application.billing.credits.balance({ ownerId: 'org_1', bucket: 'ai' })).extra).toBe(250);
		await expect(application.billing.packCheckoutUrl({ ownerId: 'org_1', bucket: 'ai', pack: 'nope', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' })).rejects.toThrow('not in db3/billing.json');
	});
	it('refuses a checkout for a plan that is not paid up front', async () => {
		await expect(application.billing.planCheckoutUrl({ ownerId: 'org_1', plan: 'team', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' })).rejects.toThrow('not paid up front');
	});
});

describe('paying a plan\'s first month up front', () => {
	it('starts the plan once paid, with its credits now and its price billed only after the paid month', async () => {
		const started: Array<{ ownerId: string; plan: string }> = [];
		application.billing.onPlanStarted(event => { started.push(event); });
		const url = await application.billing.planCheckoutUrl({ ownerId: 'org_1', plan: 'pro', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test/billing' });
		const customerId = url.split('/').at(-1)!;
		expect(provider.calls.at(-1)).toMatchObject({ method: 'planCheckoutUrl', input: { customerId, amount: 2000, description: 'Pro: first month', purchase: { plan: 'pro' } } });
		expect((await application.billing.summary('org_1')).plan).toBeNull();
		// A 100% promotion code: nothing paid and no card taken, and the plan still starts.
		const paid = { eventId: 'evt_plan', type: 'checkout.paid', customerId, checkoutId: 'cs_plan', providerId: 'in_plan', amount: 0, card: null, purchase: { plan: 'pro' }, bonusCredits: 0 } as const;
		await webhook(paid);
		await webhook(paid);
		expect(started).toEqual([{ ownerId: 'org_1', plan: 'pro' }]);
		expect((await application.billing.summary('org_1')).plan).toBe('pro');
		// No card was saved, yet the account is active, so a failed renewal enters the grace period like any other.
		expect((await application.billing.summary('org_1')).status).toBe('active');
		expect(await application.billing.hasBilling('org_1')).toBe(false);
		expect((await application.billing.credits.balance({ ownerId: 'org_1', bucket: 'ai' })).available).toBe(2000);
		expect(await BillingCharge.where('providerId', 'in_plan').first()).toMatchObject({ kind: 'invoice', state: 'paid', amount: 0, lines: [{ label: 'Pro: first month', unit: 'month' }] });
		// The paid month is never invoiced again: November has no plan line, December only from the 10th.
		expect((await application.billing.previewInvoice('org_1')).lines).toEqual([]);
		now = new Date('2027-01-01T00:00:00Z');
		await application.billing.invoicePeriod({ start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
		await application.billing.invoicePeriod({ start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z') });
		const invoices = (await BillingCharge.where('kind', 'invoice').all()).filter(charge => charge.providerId !== 'in_plan');
		expect(invoices).toHaveLength(1);
		expect(invoices[0]!.lines).toMatchObject([{ price: 'plan.pro', quantity: 21 * 24 + 12 }]);
		await expect(application.billing.planCheckoutUrl({ ownerId: 'org_1', plan: 'nope', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' })).rejects.toThrow('not in db3/billing.json');
	});

	it('bills from the same day next month, or its last day when that month is shorter', async () => {
		now = new Date('2027-01-31T09:00:00Z');
		const url = await application.billing.planCheckoutUrl({ ownerId: 'org_3', plan: 'pro', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		await webhook({ type: 'checkout.paid', customerId: url.split('/').at(-1)!, checkoutId: 'cs_jan', providerId: 'in_jan', amount: 2000, card, purchase: { plan: 'pro' }, bonusCredits: 0 });
		const account = (await application.billing.summary('org_3'));
		expect(account.plan).toBe('pro');
		const { BillingUsageRecord } = await import('@db3.ai/app/billing');
		expect((await BillingUsageRecord.query().all()).map(span => span.startedAt.toISOString())).toEqual(['2027-02-28T09:00:00.000Z']);
	});

	it('fails the webhook when a listener throws, so the provider sends it again', async () => {
		let fail = true;
		application.billing.onPlanStarted(() => { if (fail) throw new Error('server not ready'); });
		const url = await application.billing.planCheckoutUrl({ ownerId: 'org_2', plan: 'pro', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		const customerId = url.split('/').at(-1)!;
		const paid = { eventId: 'evt_plan_retry', type: 'checkout.paid', customerId, checkoutId: 'cs_retry', providerId: 'in_retry', amount: 2000, card, purchase: { plan: 'pro' }, bonusCredits: 0 } as const;
		await expect(webhook(paid)).rejects.toThrow('server not ready');
		fail = false;
		await webhook(paid);
		expect((await application.billing.summary('org_2')).plan).toBe('pro');
		expect(await BillingCharge.where('providerId', 'in_retry').all()).toHaveLength(1);
	});
});

describe('a dispute that arrives before its checkout', () => {
	it('takes the pack back and suspends the account once the checkout is recorded', async () => {
		const url = await application.billing.packCheckoutUrl({ ownerId: 'org_9', bucket: 'ai', pack: 'ai-10', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		const customerId = url.split('/').at(-1)!;
		await webhook({ type: 'charge.disputed', customerId, providerId: 'in_9', amount: 1000 });
		await webhook({ type: 'checkout.paid', customerId, checkoutId: 'cs_9', providerId: 'in_9', amount: 1000, card, purchase: { bucket: 'ai', wallet: null, credits: 1000 }, bonusCredits: 0 });
		expect((await application.billing.credits.balance({ ownerId: 'org_9', bucket: 'ai' })).extra).toBe(0);
		expect(await BillingCharge.where('providerId', 'in_9').first()).toMatchObject({ state: 'disputed' });
		expect((await application.billing.summary('org_9')).status).toBe('suspended');
		expect(await application.billing.hasBilling('org_9')).toBe(false);
	});
});

describe('waiting for card setup', () => {
	it('wakes as soon as the card is saved, and times out with false', async () => {
		expect(await application.billing.waitForBilling('org_2', { timeoutMs: 20 })).toBe(false);
		const waiting = application.billing.waitForBilling('org_1', { timeoutMs: 10_000 });
		const started = Date.now();
		await withCard('org_1');
		expect(await waiting).toBe(true);
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe('spend limit', () => {
	it('needs a card, and holds a new account to the new-account limit for the projected month', async () => {
		expect(await application.billing.checkSpend('org_1', 2400)).toMatchObject({ allowed: false, reason: 'no_card' });
		await withCard('org_1');
		expect(await application.billing.checkSpend('org_1', 2400)).toMatchObject({ allowed: true, spendLimit: 5000 });
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.medium' });
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_2', price: 'server.medium' });
		const check = await application.billing.checkSpend('org_1', 2400);
		expect(check).toMatchObject({ allowed: false, reason: 'spend_limit' });
		expect(check.projected).toBeGreaterThan(5000);
	});
});

describe('usage and the monthly invoice', () => {
	it('bills a resized server by the hour on one invoice, once', async () => {
		await withCard('org_1');
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-11-01T00:00:00Z') });
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.medium', at: new Date('2026-11-11T00:00:00Z') });
		await application.billing.stopUsage({ ownerId: 'org_1', resourceId: 'srv_1', at: new Date('2026-11-12T00:00:00Z') });
		await application.billing.recordUse({ ownerId: 'org_1', key: 'check-1', price: 'domain.check' });
		await application.billing.recordUse({ ownerId: 'org_1', key: 'check-1', price: 'domain.check' });
		const november = { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') };
		expect(await application.billing.invoicePeriod(november)).toEqual({ invoiced: 1, failed: 0 });
		expect(await application.billing.invoicePeriod(november)).toEqual({ invoiced: 0, failed: 0 });
		const invoices = provider.calls.filter((call) => call.method === 'chargeInvoice');
		expect(invoices).toHaveLength(1);
		expect(invoices[0]!.input.lines).toMatchObject([
			{ price: 'domain.check', quantity: 1, amount: 2 },
			{ price: 'server.medium', quantity: 24, amount: Math.round((2400 * 24) / 672) },
			{ price: 'server.small', quantity: 240, amount: 240 },
		]);
		expect(invoices[0]!.input.idempotencyKey).toMatch(/^invoice:.+:2026-11$/);
		expect((await application.billing.summary('org_1')).spendLimit).toBeNull();
	});

	it('keeps paid work running through the grace period after a failed invoice, then suspends', async () => {
		const customerId = await withCard('org_1');
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-10-01T00:00:00Z') });
		provider.nextStatus = 'failed';
		const october = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') };
		expect(await application.billing.invoicePeriod(october)).toEqual({ invoiced: 0, failed: 1 });
		expect((await application.billing.summary('org_1')).status).toBe('past_due');
		expect(await application.billing.hasBilling('org_1')).toBe(true);
		now = new Date('2026-11-14T00:00:00Z');
		expect((await application.billing.summary('org_1')).status).toBe('suspended');
		expect(await application.billing.hasBilling('org_1')).toBe(false);
		await webhook({ type: 'charge.paid', customerId, providerId: 'in_1', amount: 672 });
		expect((await application.billing.summary('org_1')).status).toBe('active');
	});
});

describe('complimentary accounts', () => {
	it('needs no card or spend limit, and records invoices and credit packs as paid without the provider', async () => {
		await application.billing.setComplimentary({ ownerId: 'org_1', complimentary: true });
		expect(await application.billing.hasBilling('org_1')).toBe(true);
		expect(await application.billing.checkSpend('org_1', 1_000_000)).toMatchObject({ allowed: true, spendLimit: null });
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-10-01T00:00:00Z') });
		const october = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') };
		expect(await application.billing.invoicePeriod(october)).toEqual({ invoiced: 1, failed: 0 });
		expect(await application.billing.invoicePeriod(october)).toEqual({ invoiced: 0, failed: 0 });
		const invoice = await BillingCharge.where('kind', 'invoice').firstOrFail();
		expect(invoice).toMatchObject({ state: 'paid', amount: 672 });
		expect(invoice.providerId).toMatch(/^complimentary:/);
		expect(invoice.lines).toMatchObject([{ price: 'server.small', resourceId: 'srv_1', amount: 672 }]);
		expect(await application.billing.credits.buy({ ownerId: 'org_1', bucket: 'ai', pack: 'ai-10' })).toEqual({ status: 'paid' });
		expect((await application.billing.credits.balance({ ownerId: 'org_1', bucket: 'ai' })).available).toBe(1000);
		expect(provider.calls).toEqual([]);
		expect((await application.billing.summary('org_1')).complimentary).toBe(true);

		await application.billing.setComplimentary({ ownerId: 'org_1', complimentary: false });
		expect(await application.billing.checkSpend('org_1', 672)).toMatchObject({ allowed: false, reason: 'no_card' });
	});

	it('leaves an invoice already sent to the provider tracked there when the account turns complimentary', async () => {
		await withCard('org_1');
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-10-01T00:00:00Z') });
		const october = { start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') };
		provider.nextStatus = 'pending';
		await application.billing.invoicePeriod(october);
		const sent = (await BillingCharge.where('kind', 'invoice').firstOrFail()).providerId;
		await application.billing.setComplimentary({ ownerId: 'org_1', complimentary: true });
		provider.nextStatus = 'paid';
		await application.billing.invoicePeriod(october);
		expect(await BillingCharge.where('kind', 'invoice').firstOrFail()).toMatchObject({ providerId: sent, state: 'paid' });
	});
});

describe('invoice preview and history', () => {
	it('counts the platform fee the first resource of a month brings in against the spend limit', async () => {
		application = new App({ db: database.db, billing: { provider, config: parseBillingConfig({ ...billingConfigJson, platformFee: { amount: 500, label: 'Platform fee' } }), now: () => now } });
		await withCard('org_1');
		expect(await application.billing.checkSpend('org_1', 4800)).toMatchObject({ allowed: false, reason: 'spend_limit', projected: 5300 });
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-11-01T00:00:00Z') });
		expect((await application.billing.checkSpend('org_1', 100)).projected).toBe(672 + 500 + 100);
	});

	it('shows this month so far, then the charged invoice in the history', async () => {
		await withCard('org_1');
		await application.billing.startUsage({ ownerId: 'org_1', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-11-01T00:00:00Z') });
		const preview = await application.billing.previewInvoice('org_1');
		expect(preview).toMatchObject({ currency: 'usd', amount: 228, lines: [{ price: 'server.small', quantity: 228, unit: 'hour' }] });
		expect(await application.billing.invoices('org_1')).toEqual([]);
		now = new Date('2026-12-01T00:00:00Z');
		await application.billing.invoicePeriod({ start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') });
		const [invoice] = await application.billing.invoices('org_1');
		expect(invoice).toMatchObject({ kind: 'invoice', state: 'paid', amount: 672, complimentary: false, payUrl: null, lines: [{ price: 'server.small', quantity: 672 }] });
		expect(await application.billing.invoices('org_2')).toEqual([]);
	});
});

describe('paying in another currency', () => {
	it('charges a GBP owner in pounds, then locks the currency at the first checkout', async () => {
		expect(application.billing.currencyForCountry('GB')).toBe('gbp');
		await application.billing.setCurrency({ ownerId: 'org_uk', currency: 'gbp' });
		expect(await application.billing.summary('org_uk')).toMatchObject({ currency: 'gbp', currencyLocked: false, spendLimit: 4000 });
		const url = await application.billing.packCheckoutUrl({ ownerId: 'org_uk', bucket: 'ai', pack: 'ai-10', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		expect(provider.calls.at(-1)!.input).toMatchObject({ currency: 'gbp', amount: 800 });
		expect((await application.billing.summary('org_uk')).currencyLocked).toBe(true);
		await expect(application.billing.setCurrency({ ownerId: 'org_uk', currency: 'usd' })).rejects.toBeInstanceOf(BillingCurrencyLockedError);
		await application.billing.setCurrency({ ownerId: 'org_uk', currency: 'gbp' });
		const customerId = url.split('/').at(-1)!;
		await webhook({ type: 'checkout.paid', customerId, checkoutId: 'cs_uk', providerId: 'in_uk', amount: 800, card, purchase: { bucket: 'ai', wallet: null, credits: 1000 }, bonusCredits: 0 });
		expect(await BillingCharge.where('providerId', 'in_uk').first()).toMatchObject({ currency: 'gbp', amount: 800 });

		await application.billing.startUsage({ ownerId: 'org_uk', resourceId: 'srv_1', price: 'server.medium', at: new Date('2026-11-01T00:00:00Z') });
		expect((await application.billing.previewInvoice('org_uk')).currency).toBe('gbp');
		// The spend check takes a main-currency amount, converts it at the rate and answers in pounds.
		expect(await application.billing.checkSpend('org_uk', 2400)).toMatchObject({ projected: 1900 + 1920, spendLimit: 4000, allowed: true });
		// A price key uses the hand-picked pound price; a resize counts only the difference.
		expect(await application.billing.checkSpend('org_uk', { price: 'server.medium' })).toMatchObject({ projected: 1900 + 1900 });
		expect(await application.billing.checkSpend('org_uk', { price: 'server.medium', replaces: 'server.small' })).toMatchObject({ projected: 1900 + 1900 - 538 });
		const november = { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') };
		await application.billing.invoicePeriod(november);
		expect(provider.calls.filter((call) => call.method === 'chargeInvoice').at(-1)!.input).toMatchObject({ currency: 'gbp', lines: [{ price: 'server.medium', amount: 1900 }] });
		await expect(application.billing.setCurrency({ ownerId: 'org_uk', currency: 'eur' })).rejects.toThrow('not in db3/billing.json');
	});

	it('never locks a complimentary account', async () => {
		await application.billing.setComplimentary({ ownerId: 'org_free', complimentary: true });
		await application.billing.credits.buy({ ownerId: 'org_free', bucket: 'ai', pack: 'ai-10' });
		await application.billing.setCurrency({ ownerId: 'org_free', currency: 'gbp' });
		expect(await application.billing.summary('org_free')).toMatchObject({ currency: 'gbp', currencyLocked: false });
	});
});

describe('choosing the main currency', () => {
	it('creates no account for an owner that has none', async () => {
		await application.billing.setCurrency({ ownerId: 'org_us', currency: 'usd' });
		expect(await BillingAccount.where('ownerId', 'org_us').first()).toBeNull();
	});
});

describe('currency locks from earlier payments', () => {
	it('locks an account that paid before currencies existed, and lets a locked owner pick its own currency again', async () => {
		await withCard('org_old');
		await application.billing.startUsage({ ownerId: 'org_old', resourceId: 'srv_1', price: 'server.small', at: new Date('2026-10-01T00:00:00Z') });
		await application.billing.invoicePeriod({ start: new Date('2026-10-01T00:00:00Z'), end: new Date('2026-11-01T00:00:00Z') });
		// As if the invoice had been charged before the lock column existed.
		await BillingAccount.where('ownerId', 'org_old').patch({ currency: null, currencyLockedAt: null });
		await expect(application.billing.setCurrency({ ownerId: 'org_old', currency: 'gbp' })).rejects.toBeInstanceOf(BillingCurrencyLockedError);
		expect(await application.billing.summary('org_old')).toMatchObject({ currency: 'usd', currencyLocked: true });
		await application.billing.setCurrency({ ownerId: 'org_old', currency: 'usd' });
	});
});

describe('a plan paid up front in another currency', () => {
	it('charges the first month in the owner currency and locks it', async () => {
		await application.billing.setCurrency({ ownerId: 'org_plan_uk', currency: 'gbp' });
		await application.billing.planCheckoutUrl({ ownerId: 'org_plan_uk', plan: 'pro', name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test' });
		expect(provider.calls.at(-1)).toMatchObject({ method: 'planCheckoutUrl', input: { currency: 'gbp', amount: 1600 } });
		expect((await application.billing.summary('org_plan_uk')).currencyLocked).toBe(true);
	});
});
