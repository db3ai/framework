import { describe, expect, it } from 'vitest';
import { amountIn, convertAmount, currencyForCountry, parseBillingConfig, usageInvoiceLines } from '../index';
import { billingConfigJson } from './support/billingConfigJson';

const config = parseBillingConfig(billingConfigJson);

describe('amounts in other currencies', () => {
	it('uses a hand-picked amount when set, and converts at the rate otherwise', () => {
		expect(amountIn(config, config.prices['server.medium'], 'gbp')).toBe(1900);
		expect(amountIn(config, config.prices['server.small'], 'gbp')).toBe(538);
		expect(amountIn(config, config.prices['server.small'], 'usd')).toBe(672);
		expect(() => convertAmount(config, 100, 'eur')).toThrow('not in db3/billing.json currencies');
	});

	it('keeps the value when the currencies have different minor units', () => {
		// $12.00 is 1,200 cents; at 150 yen to the dollar that is 1,800 yen, and yen have no minor unit.
		expect(convertAmount(config, 1200, 'jpy')).toBe(1800);
	});

	it('starts owners in the currency that lists their country, or the main currency', () => {
		expect(currencyForCountry(config, 'gb')).toBe('gbp');
		expect(currencyForCountry(config, 'JP')).toBe('jpy');
		expect(currencyForCountry(config, 'FR')).toBe('usd');
		expect(currencyForCountry(config, null)).toBe('usd');
	});

	it('works out invoice lines in the owner currency, platform fee included', () => {
		const withFee = parseBillingConfig({ ...billingConfigJson, platformFee: { amount: 500, amounts: { gbp: 400 }, label: 'Platform' } });
		const november = { start: new Date('2026-11-01T00:00:00Z'), end: new Date('2026-12-01T00:00:00Z') };
		const lines = usageInvoiceLines(withFee, 'gbp', november, [{ resourceId: 'srv_1', price: 'server.medium', startedAt: november.start, endedAt: null }], [{ key: 'c1', price: 'domain.check', quantity: 3, at: november.start }]);
		expect(lines.map(line => [line.price, line.amount])).toEqual([['domain.check', 6], ['server.medium', 1900], ['platform-fee', 400]]);
	});
});
