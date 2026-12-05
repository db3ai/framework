import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '@db3.ai/app';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { BillingCreditsExhaustedError, billingModels, parseBillingConfig, type BillingProviderEvent } from '@db3.ai/app/billing';
import { billingConfigJson } from './support/billingConfigJson';
import { FakeBillingProvider } from './support/FakeBillingProvider';

let database: GeneratedTestDatabase;
let application: App;
let provider: FakeBillingProvider;
let now: Date;
let events = 0;

const card = { brand: 'visa', last4: '4242', fingerprint: 'fp_1', country: 'GB', expMonth: 12, expYear: 2030 };
const org = { ownerId: 'org_1', bucket: 'ai' };
const credits = () => application.billing.credits;
const available = async (ref: { ownerId: string; wallet?: string; bucket: string } = org) => (await credits().balance(ref)).available;
const webhook = (event: Omit<BillingProviderEvent, 'eventId'>) =>
	application.billing.handleWebhook(Buffer.from(JSON.stringify({ eventId: `evt_${++events}`, ...event })), 'ok');

/** Saves a card for `ownerId` through the same path as the hosted setup page. */
async function withCard(ownerId = 'org_1') {
	await application.billing.cardSetupUrl({ ownerId, name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test/billing' });
	const accountId = provider.calls.filter((call) => call.method === 'createCustomer').at(-1)!.input.accountId;
	await webhook({ type: 'card.saved', customerId: `cus_${accountId}`, card });
	return `cus_${accountId}`;
}

beforeEach(async () => {
	database = await createGeneratedTestDatabase('credits');
	provider = new FakeBillingProvider();
	now = new Date('2026-11-10T12:00:00Z');
	application = new App({ db: database.db, billing: { provider, config: parseBillingConfig(billingConfigJson), now: () => now } });
	await application.db.install(...billingModels);
});

afterEach(async () => {
	try { if (application) await application.close(); } finally { if (database) await database.destroy(); }
});

describe('packs and spends', () => {
	it('grants a paid pack, spends once per key and refuses when empty', async () => {
		await withCard();
		expect(await credits().buy({ ...org, pack: 'ai-10' })).toEqual({ status: 'paid' });
		expect(await credits().balance(org)).toEqual({ available: 1000, monthly: null, extra: 1000, held: 0, owed: 0 });
		expect((await credits().spend({ ...org, credits: 600, key: 'run-1', source: 'studio' })).available).toBe(400);
		expect((await credits().spend({ ...org, credits: 600, key: 'run-1', source: 'studio' })).available).toBe(400);
		const error = await credits().spend({ ...org, credits: 600, key: 'run-2', source: 'studio' }).catch((caught) => caught);
		expect(error).toBeInstanceOf(BillingCreditsExhaustedError);
		expect(error).toMatchObject({ balance: 400, topUpStarted: false });
	});

	it('records finished work past zero as owed, and takes it from the next grant', async () => {
		await credits().grant({ ...org, credits: 1000, key: 'coupon:1', source: 'coupon' });
		await expect(credits().spend({ ...org, credits: 1500, key: 'big-run', source: 'studio' })).rejects.toBeInstanceOf(BillingCreditsExhaustedError);
		expect(await credits().spend({ ...org, credits: 1500, key: 'big-run', source: 'studio', overdraw: true })).toMatchObject({ available: -500, owed: 500 });
		await credits().grant({ ...org, credits: 800, key: 'coupon:2', source: 'coupon' });
		expect(await credits().balance(org)).toMatchObject({ available: 300, extra: 300, owed: 0 });
	});

	it('prices work by its cost plus the markup', () => {
		expect(credits().forCost('ai', 0)).toBe(0);
		expect(credits().forCost('ai', 0.01)).toBe(1);
		expect(credits().forCost('ai', 250)).toBe(300);
		expect(credits().forCost('ai', 2.5)).toBe(3);
	});

	it('settles growing work up to a total, spending only the difference each time', async () => {
		await credits().grant({ ...org, credits: 1000, key: 'coupon:1', source: 'coupon' });
		const settle = (total: number) => credits().settle({ ...org, key: 'ai-run:1', total, source: 'studio' });
		expect(await settle(0)).toMatchObject({ spent: 0, balance: { available: 1000 } });
		expect(await settle(5)).toMatchObject({ spent: 5, balance: { available: 995 } });
		expect(await settle(5)).toMatchObject({ spent: 0 });
		expect(await settle(8)).toMatchObject({ spent: 3, balance: { available: 992 } });
		expect(await settle(2)).toMatchObject({ spent: 0, balance: { available: 992 } });
		expect(await credits().settle({ ...org, key: 'ai-run:10', total: 1200, source: 'tests' })).toMatchObject({ spent: 1200, balance: { available: -208 } });
		expect(await credits().usage('org_1')).toEqual([
			{ wallet: null, bucket: 'ai', source: 'tests', credits: 1200 },
			{ wallet: null, bucket: 'ai', source: 'studio', credits: 8 },
		]);
	});

	it('lets work start only while credits are left, the owner is complimentary, and not suspended', async () => {
		expect(await credits().canStart(org)).toBe(false);
		const customerId = await withCard();
		expect(await credits().canStart(org)).toBe(false);
		await credits().buy({ ...org, pack: 'ai-10' });
		expect(await credits().canStart(org)).toBe(true);
		await credits().spend({ ...org, credits: 1000, key: 'all-of-it', source: 'studio' });
		expect(await credits().canStart(org)).toBe(false);
		await application.billing.setComplimentary({ ownerId: 'org_1', complimentary: true });
		expect(await credits().canStart(org)).toBe(true);
		await webhook({ type: 'charge.disputed', customerId, providerId: 'pi_1', amount: 1000 });
		expect(await credits().canStart(org)).toBe(false);
	});

	it('tops up automatically when the wallet falls below the threshold', async () => {
		await withCard();
		await credits().setAutoTopUp({ ...org, pack: 'ai-10' });
		expect(await credits().autoTopUps('org_1')).toEqual([{ wallet: null, bucket: 'ai', pack: 'ai-10' }]);
		await credits().buy({ ...org, pack: 'ai-10' });
		await credits().spend({ ...org, credits: 950, key: 'run-1', source: 'studio' });
		expect(await available()).toBe(1050);
		expect(provider.calls.filter((call) => call.method === 'chargeOnce')).toHaveLength(2);
		await credits().setAutoTopUp({ ...org, pack: null });
		expect(await credits().autoTopUps('org_1')).toEqual([]);
	});

	it('takes a disputed pack back: what is left goes, and what was spent from it is owed', async () => {
		const customerId = await withCard();
		await credits().buy({ ...org, pack: 'ai-50' });
		await credits().spend({ ...org, credits: 200, key: 'run-1', source: 'studio' });
		await webhook({ type: 'charge.disputed', customerId, providerId: 'pi_1', amount: 5000 });
		await webhook({ type: 'charge.disputed', customerId, providerId: 'pi_1', amount: 5000 });
		expect(await credits().balance(org)).toMatchObject({ available: -200, extra: 0, owed: 200 });
		expect(await application.billing.hasBilling('org_1')).toBe(false);
	});

	it('refunds a spend to the grants that paid it; credits from an expired grant stay expired', async () => {
		await credits().grant({ ...org, credits: 100, key: 'trial', source: 'trial', expiresAt: new Date('2026-11-20T00:00:00Z') });
		await credits().grant({ ...org, credits: 100, key: 'coupon', source: 'coupon' });
		await credits().spend({ ...org, credits: 150, key: 'article-1', source: 'articles' });
		expect(await available()).toBe(50);
		await credits().refund('article-1');
		await credits().refund('article-1');
		expect(await available()).toBe(200);
		await credits().spend({ ...org, credits: 150, key: 'article-2', source: 'articles' });
		now = new Date('2026-11-25T00:00:00Z');
		await credits().refund('article-2');
		expect(await available()).toBe(100);
		expect(await credits().usage('org_1', { since: new Date('2026-11-01T00:00:00Z') })).toEqual([]);
	});
});

describe('monthly allowances', () => {
	it('adds use-or-lose credits each calendar month, spent before packs', async () => {
		await credits().grant({ ...org, credits: 1000, key: 'pack', source: 'pack' });
		await credits().setAllowance({ ...org, allowance: { credits: 500 } });
		expect(await credits().balance(org)).toEqual({ available: 1500, monthly: { credits: 500, left: 500, endsAt: new Date('2026-12-01T00:00:00Z') }, extra: 1000, held: 0, owed: 0 });
		await credits().spend({ ...org, credits: 300, key: 'run-1', source: 'studio' });
		expect(await credits().balance(org)).toMatchObject({ monthly: { left: 200 }, extra: 1000 });
		now = new Date('2026-12-02T09:00:00Z');
		expect(await credits().balance(org)).toMatchObject({ available: 1500, monthly: { credits: 500, left: 500, endsAt: new Date('2027-01-01T00:00:00Z') }, extra: 1000 });
		await credits().setAllowance({ ...org, allowance: null });
		expect(await credits().balance(org)).toMatchObject({ monthly: { left: 500 } });
		now = new Date('2027-01-02T09:00:00Z');
		expect(await credits().balance(org)).toMatchObject({ available: 1000, monthly: null });
	});

	it('counts periods from an anchor date, and can prorate a wallet that starts mid-period', async () => {
		const anchor = new Date('2026-10-31T00:00:00Z');
		await credits().setAllowance({ ownerId: 'org_1', wallet: 'website:1', bucket: 'ai', allowance: { credits: 300, anchor } });
		expect((await credits().balance({ ownerId: 'org_1', wallet: 'website:1', bucket: 'ai' })).monthly).toEqual({ credits: 300, left: 300, endsAt: new Date('2026-11-30T00:00:00Z') });
		await credits().setAllowance({ ownerId: 'org_1', wallet: 'website:2', bucket: 'ai', allowance: { credits: 300, anchor, firstPeriod: 'prorated' } });
		expect((await credits().balance({ ownerId: 'org_1', wallet: 'website:2', bucket: 'ai' })).monthly).toMatchObject({ credits: 195 });
		now = new Date('2026-12-01T00:00:00Z');
		expect((await credits().balance({ ownerId: 'org_1', wallet: 'website:2', bucket: 'ai' })).monthly).toEqual({ credits: 300, left: 300, endsAt: new Date('2026-12-31T00:00:00Z') });
	});

	it('stops refills while paused, and gives a prorated share on resume', async () => {
		await credits().setAllowance({ ...org, allowance: { credits: 300 } });
		await credits().pauseAllowance(org);
		now = new Date('2026-12-16T00:00:00Z');
		expect(await credits().balance(org)).toMatchObject({ available: 0, monthly: null });
		await credits().resumeAllowance(org);
		expect((await credits().balance(org)).monthly).toMatchObject({ credits: 154 });
		now = new Date('2027-01-05T00:00:00Z');
		expect((await credits().balance(org)).monthly).toMatchObject({ credits: 300 });
	});
});

describe('plans', () => {
	it('bills one monthly price for the hours it ran, and refills the plan credits every month', async () => {
		await withCard();
		now = new Date('2026-11-16T00:00:00Z');
		await application.billing.setPlan({ ownerId: 'org_1', plan: 'pro' });
		expect((await application.billing.summary('org_1')).plan).toBe('pro');
		expect(await credits().balance(org)).toMatchObject({ available: 2000, monthly: { credits: 2000 } });
		now = new Date('2026-11-30T12:00:00Z');
		const [line] = (await application.billing.previewInvoice('org_1')).lines;
		expect(line).toMatchObject({ price: 'plan.pro', label: 'Pro plan' });
		expect(line!.amount).toBeGreaterThan(0);
		expect(line!.amount).toBeLessThan(2000);
		now = new Date('2026-12-01T00:00:00Z');
		expect(await credits().balance(org)).toMatchObject({ available: 2000, monthly: { endsAt: new Date('2027-01-01T00:00:00Z') } });
		await application.billing.setPlan({ ownerId: 'org_1', plan: null });
		// Cancelling and choosing the plan again in one month never refills that month.
		await application.billing.setPlan({ ownerId: 'org_1', plan: 'pro' });
		expect(await credits().balance(org)).toMatchObject({ available: 2000 });
		await application.billing.setPlan({ ownerId: 'org_1', plan: null });
		now = new Date('2027-01-02T00:00:00Z');
		expect(await credits().balance(org)).toMatchObject({ available: 0, monthly: null });
		expect((await application.billing.summary('org_1')).plan).toBeNull();
	});
});

describe('wallets', () => {
	it('keeps each wallet\'s credits apart under one owner, and reports usage per wallet', async () => {
		const one = { ownerId: 'org_1', wallet: 'website:1', bucket: 'ai' };
		const two = { ownerId: 'org_1', wallet: 'website:2', bucket: 'ai' };
		await credits().grant({ ...one, credits: 100, key: 'w1', source: 'plan' });
		await credits().grant({ ...two, credits: 50, key: 'w2', source: 'plan' });
		await credits().spend({ ...one, credits: 40, key: 'a', source: 'articles' });
		await expect(credits().spend({ ...two, credits: 60, key: 'b', source: 'articles' })).rejects.toMatchObject({ wallet: 'website:2', balance: 50 });
		expect([await available(one), await available(two), await available()]).toEqual([60, 50, 0]);
		expect(await credits().usage('org_1')).toEqual([{ wallet: 'website:1', bucket: 'ai', source: 'articles', credits: 40 }]);
		expect(await credits().usage('org_1', { wallet: 'website:2' })).toEqual([]);
	});
});

describe('holds', () => {
	it('sets credits aside so parallel work cannot start on the same credits, until spent, released or expired', async () => {
		await credits().grant({ ...org, credits: 100, key: 'coupon', source: 'coupon' });
		const until = new Date('2026-11-10T13:00:00Z');
		expect(await credits().hold({ ...org, credits: 80, key: 'ai-run:1', until })).toMatchObject({ available: 20, held: 80 });
		await expect(credits().hold({ ...org, credits: 30, key: 'ai-run:2', until })).rejects.toBeInstanceOf(BillingCreditsExhaustedError);
		// A refused bigger hold keeps the one the work already has.
		await expect(credits().hold({ ...org, credits: 120, key: 'ai-run:1', until })).rejects.toBeInstanceOf(BillingCreditsExhaustedError);
		expect(await credits().balance(org)).toMatchObject({ available: 20, held: 80 });
		expect(await credits().hold({ ...org, credits: 60, key: 'ai-run:1', until })).toMatchObject({ available: 40, held: 60 });
		expect(await credits().settle({ ...org, key: 'ai-run:1', total: 55, source: 'studio' })).toMatchObject({ spent: 55, balance: { available: 45, held: 0 } });
		await credits().hold({ ...org, credits: 40, key: 'ai-run:3', until });
		await credits().release('ai-run:3');
		await credits().hold({ ...org, credits: 40, key: 'ai-run:4', until });
		now = new Date('2026-11-10T13:00:01Z');
		expect(await credits().balance(org)).toMatchObject({ available: 45, held: 0 });
	});

	it('never refuses a complimentary owner', async () => {
		await application.billing.setComplimentary({ ownerId: 'org_1', complimentary: true });
		expect(await credits().hold({ ...org, credits: 80, key: 'ai-run:1', until: new Date('2026-11-11T00:00:00Z') })).toMatchObject({ available: -80 });
		expect(await credits().spend({ ...org, credits: 30, key: 'ai-run:1', source: 'studio' })).toMatchObject({ available: -30, owed: 30 });
	});
});
