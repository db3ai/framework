import type { BillingAmount, BillingConfig } from './contracts';

/** Digits after the decimal point in a currency's minor unit: 2 for GBP and USD, 0 for JPY. */
export function currencyDigits(currency: string): number {
	return new Intl.NumberFormat('en', { style: 'currency', currency: currency.toUpperCase() }).resolvedOptions().maximumFractionDigits ?? 2;
}

/**
 * What `item` costs in `currency`, in that currency's minor units: its own `amounts` entry when
 * `db3/billing.json` sets one, otherwise its main-currency `amount` converted at the currency's
 * `rate` and rounded to the nearest minor unit.
 */
export function amountIn(config: BillingConfig, item: BillingAmount, currency: string): number {
	const own = Object.entries(item.amounts ?? {}).find(([code]) => code === currency)?.[1];
	return own ?? convertAmount(config, item.amount, currency);
}

/** Converts a main-currency amount (minor units) into `currency` at its configured rate. */
export function convertAmount(config: BillingConfig, amount: number, currency: string): number {
	if (currency === config.currency) return amount;
	const other = Object.entries(config.currencies).find(([code]) => code === currency)?.[1];
	if (!other) throw new Error(`Currency ${currency} is not in db3/billing.json currencies.`);
	const scale = 10 ** (currencyDigits(currency) - currencyDigits(config.currency));
	return Math.round(amount * other.rate * scale);
}

/** The currency a new owner in `country` (ISO 3166, any case) starts in: the one that lists it, else the main currency. */
export function currencyForCountry(config: BillingConfig, country: string | null | undefined): string {
	const code = country?.toUpperCase();
	if (!code) return config.currency;
	return Object.entries(config.currencies).find(([, entry]) => entry.countries.includes(code))?.[0] ?? config.currency;
}
