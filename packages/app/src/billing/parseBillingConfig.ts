import type { BillingAmount, BillingConfig, BillingCreditBucket, BillingCreditPack, BillingCurrency, BillingPlan, BillingPrice } from './contracts';

const PRICE_PER = ['month', 'day', 'use'] as const;
const KEY = /^[a-z0-9][a-z0-9._-]*$/;
const CURRENCY = /^[a-z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** Thrown when `db3/billing.json` is invalid; `path` names the bad field. */
export class BillingConfigError extends Error {
	constructor(readonly path: string, message: string) {
		super(`db3/billing.json ${path}: ${message}`);
		this.name = 'BillingConfigError';
	}
}

/**
 * Validates the parsed JSON of `db3/billing.json`.
 *
 * Amounts are whole minor units. Price and pack keys are lower-case slugs, so
 * they can be stored on usage rows and shown in provider metadata.
 */
export function parseBillingConfig(input: unknown): BillingConfig {
	const root = object(input, '');
	const currency = string(root.currency, 'currency');
	if (!CURRENCY.test(currency)) throw new BillingConfigError('currency', 'must be a lower-case ISO 4217 code');
	const currencies = new Map<string, BillingCurrency>();
	const countries = new Set<string>();
	for (const [code, value] of Object.entries(object(root.currencies ?? {}, 'currencies'))) {
		const path = `currencies.${code}`;
		if (!CURRENCY.test(code) || code === currency) throw new BillingConfigError(path, 'must be a lower-case ISO 4217 code other than the main currency');
		const entry = object(value, path);
		const rate = entry.rate;
		if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) throw new BillingConfigError(`${path}.rate`, `must be a number above 0: one ${currency} in ${code}, such as 0.8`);
		const list = entry.countries ?? [];
		if (!Array.isArray(list) || list.some(country => typeof country !== 'string' || !COUNTRY.test(country))) throw new BillingConfigError(`${path}.countries`, 'must be a list of upper-case ISO 3166 country codes, such as ["GB"]');
		for (const country of list as string[]) {
			if (countries.has(country)) throw new BillingConfigError(`${path}.countries`, `${country} is listed under two currencies`);
			countries.add(country);
		}
		currencies.set(code, { rate, countries: [...list as string[]] });
	}
	const money = (value: Record<string, unknown>, path: string, read: (input: unknown, at: string) => number = amount): BillingAmount => {
		const result = read(value.amount, `${path}.amount`);
		if (value.amounts === undefined) return { amount: result };
		const amounts = Object.entries(object(value.amounts, `${path}.amounts`)).map(([code, other]) => {
			if (!currencies.has(code)) throw new BillingConfigError(`${path}.amounts.${code}`, 'names no currency in currencies');
			return [code, read(other, `${path}.amounts.${code}`)] as const;
		});
		return { amount: result, amounts: Object.fromEntries(amounts) };
	};
	const prices = new Map<string, BillingPrice>();
	for (const [key, value] of entries(root.prices, 'prices')) {
		const path = `prices.${key}`;
		const price = object(value, path);
		const per = string(price.per, `${path}.per`);
		if (!PRICE_PER.includes(per as BillingPrice['per'])) throw new BillingConfigError(`${path}.per`, `must be one of ${PRICE_PER.join(', ')}`);
		prices.set(key, { per: per as BillingPrice['per'], ...money(price, path), label: string(price.label, `${path}.label`) });
	}
	const credits: Record<string, BillingCreditBucket> = {};
	for (const [key, value] of entries(root.credits ?? {}, 'credits')) {
		const path = `credits.${key}`;
		const bucket = object(value, path);
		const packs: Record<string, BillingCreditPack> = {};
		for (const [packKey, packValue] of entries(bucket.packs, `${path}.packs`)) {
			const pack = object(packValue, `${path}.packs.${packKey}`);
			packs[packKey] = {
				...money(pack, `${path}.packs.${packKey}`, positive),
				credits: positive(pack.credits, `${path}.packs.${packKey}.credits`),
			};
		}
		let autoTopUp: BillingCreditBucket['autoTopUp'];
		if (bucket.autoTopUp !== undefined) {
			const top = object(bucket.autoTopUp, `${path}.autoTopUp`);
			const pack = string(top.pack, `${path}.autoTopUp.pack`);
			if (!packs[pack]) throw new BillingConfigError(`${path}.autoTopUp.pack`, `names no pack in ${path}.packs`);
			autoTopUp = { below: amount(top.below, `${path}.autoTopUp.below`), pack };
		}
		let fromCost: BillingCreditBucket['fromCost'];
		if (bucket.fromCost !== undefined) {
			const cost = object(bucket.fromCost, `${path}.fromCost`);
			const markup = cost.markup;
			if (typeof markup !== 'number' || !Number.isFinite(markup) || markup < 0 || markup > 10) throw new BillingConfigError(`${path}.fromCost.markup`, 'must be a number from 0 to 10, such as 0.2 for 20%');
			fromCost = { minorPerCredit: positive(cost.minorPerCredit, `${path}.fromCost.minorPerCredit`), markup };
		}
		credits[key] = { label: string(bucket.label, `${path}.label`), packs, ...(autoTopUp ? { autoTopUp } : {}), ...(fromCost ? { fromCost } : {}) };
	}
	const plans: Record<string, BillingPlan> = Object.fromEntries(entries(root.plans ?? {}, 'plans').map(([key, value]) => {
		const path = `plans.${key}`;
		const plan = object(value, path);
		const price = string(plan.price, `${path}.price`);
		if (prices.get(price)?.per !== 'month') throw new BillingConfigError(`${path}.price`, 'must name a month price in prices');
		const planCredits = Object.fromEntries(entries(plan.credits ?? {}, `${path}.credits`).map(([bucket, amountValue]) => {
			if (!Object.hasOwn(credits, bucket)) throw new BillingConfigError(`${path}.credits.${bucket}`, 'names no bucket in credits');
			return [bucket, positive(amountValue, `${path}.credits.${bucket}`)] as const;
		}));
		if (plan.upfront !== undefined && typeof plan.upfront !== 'boolean') throw new BillingConfigError(`${path}.upfront`, 'must be true or false');
		return [key, { label: string(plan.label, `${path}.label`), price, credits: planCredits, upfront: plan.upfront === true }] as const;
	}));
	let platformFee: BillingConfig['platformFee'];
	if (root.platformFee !== undefined) {
		const fee = object(root.platformFee, 'platformFee');
		platformFee = { ...money(fee, 'platformFee'), label: string(fee.label, 'platformFee.label') };
	}
	return {
		currency,
		currencies: Object.fromEntries(currencies),
		graceDays: amount(root.graceDays, 'graceDays'),
		newAccountSpendLimit: amount(root.newAccountSpendLimit, 'newAccountSpendLimit'),
		prices: Object.fromEntries(prices),
		credits,
		plans,
		...(platformFee ? { platformFee } : {}),
	};
}

function object(value: unknown, path: string): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BillingConfigError(path || '(root)', 'must be an object');
	return value as Record<string, unknown>;
}

function entries(value: unknown, path: string): [string, unknown][] {
	const result = Object.entries(object(value, path));
	for (const [key] of result) if (!KEY.test(key)) throw new BillingConfigError(`${path}.${key}`, 'key must be a lower-case slug');
	return result;
}

function string(value: unknown, path: string): string {
	if (typeof value !== 'string' || value.trim() === '') throw new BillingConfigError(path, 'must be a non-empty string');
	return value;
}

function amount(value: unknown, path: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0) throw new BillingConfigError(path, 'must be a whole number of minor units, 0 or more');
	return value as number;
}

function positive(value: unknown, path: string): number {
	const result = amount(value, path);
	if (result === 0) throw new BillingConfigError(path, 'must be more than 0');
	return result;
}
