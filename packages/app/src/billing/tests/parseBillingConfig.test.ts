import { describe, expect, it } from 'vitest';
import { BillingConfigError, parseBillingConfig } from '../index';
import { billingConfigJson } from './support/billingConfigJson';

describe('parseBillingConfig', () => {
	it('reads prices, credit packs and limits from db3/billing.json', () => {
		const config = parseBillingConfig(billingConfigJson);
		expect(config.currency).toBe('usd');
		expect(config.currencies.gbp).toEqual({ rate: 0.8, countries: ['GB', 'IM'] });
		expect(config.prices['server.medium'].amounts).toEqual({ gbp: 1900 });
		expect(config.prices['server.small']).toEqual({ per: 'month', amount: 672, label: 'db3 Server (1 GB)' });
		expect(config.credits.ai.autoTopUp).toEqual({ below: 100, pack: 'ai-10' });
		expect(config.credits.ai.fromCost).toEqual({ minorPerCredit: 1, markup: 0.2 });
		expect(config.newAccountSpendLimit).toBe(5000);
		expect(config.plans.pro).toEqual({ label: 'Pro', price: 'plan.pro', credits: { ai: 2000 }, upfront: true });
	});

	it.each([
		[{ ...billingConfigJson, currency: 'USD' }, 'currency'],
		[{ ...billingConfigJson, graceDays: -1 }, 'graceDays'],
		[{ ...billingConfigJson, currencies: { usd: { rate: 1 } } }, 'currencies.usd'],
		[{ ...billingConfigJson, currencies: { GBP: { rate: 0.8 } } }, 'currencies.GBP'],
		[{ ...billingConfigJson, currencies: { gbp: { rate: 0 } } }, 'currencies.gbp.rate'],
		[{ ...billingConfigJson, currencies: { gbp: { rate: 0.8, countries: ['gb'] } } }, 'currencies.gbp.countries'],
		[{ ...billingConfigJson, currencies: { gbp: { rate: 0.8, countries: ['GB'] }, eur: { rate: 0.9, countries: ['GB'] } } }, 'currencies.eur.countries'],
		[{ ...billingConfigJson, prices: { 'server.small': { per: 'month', amount: 1, amounts: { eur: 1 }, label: 'x' } } }, 'prices.server.small.amounts.eur'],
		[{ ...billingConfigJson, credits: { ai: { label: 'AI', packs: { p: { amount: 100, amounts: { gbp: 0 }, credits: 1 } } } } }, 'credits.ai.packs.p.amounts.gbp'],
		[{ ...billingConfigJson, prices: { 'server.small': { per: 'hour', amount: 1, label: 'x' } } }, 'prices.server.small.per'],
		[{ ...billingConfigJson, prices: { 'server.small': { per: 'month', amount: 1.5, label: 'x' } } }, 'prices.server.small.amount'],
		[{ ...billingConfigJson, prices: { Server: { per: 'month', amount: 1, label: 'x' } } }, 'prices.Server'],
		[{ ...billingConfigJson, credits: { ai: { label: 'AI', packs: {}, autoTopUp: { below: 1, pack: 'nope' } } } }, 'credits.ai.autoTopUp.pack'],
		[{ ...billingConfigJson, credits: { ai: { label: 'AI', packs: { p: { amount: 100, credits: 0 } } } } }, 'credits.ai.packs.p.credits'],
		[{ ...billingConfigJson, credits: { ai: { label: 'AI', packs: {}, fromCost: { minorPerCredit: 1, markup: '20%' } } } }, 'credits.ai.fromCost.markup'],
		[{ ...billingConfigJson, credits: { ai: { label: 'AI', packs: {}, fromCost: { minorPerCredit: 0, markup: 0.2 } } } }, 'credits.ai.fromCost.minorPerCredit'],
		[{ ...billingConfigJson, plans: { pro: { label: 'Pro', price: 'domain.check', credits: {} } } }, 'plans.pro.price'],
		[{ ...billingConfigJson, plans: { pro: { label: 'Pro', price: 'plan.pro', credits: { video: 10 } } } }, 'plans.pro.credits.video'],
		[{ ...billingConfigJson, plans: { pro: { label: 'Pro', price: 'plan.pro', credits: {}, upfront: 'yes' } } }, 'plans.pro.upfront'],
	])('names the bad field', (input, path) => {
		expect(() => parseBillingConfig(input)).toThrow(BillingConfigError);
		try {
			parseBillingConfig(input);
		} catch (error) {
			expect((error as BillingConfigError).path).toBe(path);
		}
	});
});
