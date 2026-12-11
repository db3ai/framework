/** A `db3/billing.json` shaped like db3 Cloud's, used across billing tests. */
export const billingConfigJson = {
	currency: 'usd',
	currencies: {
		gbp: { rate: 0.8, countries: ['GB', 'IM'] },
		jpy: { rate: 150, countries: ['JP'] },
	},
	graceDays: 3,
	newAccountSpendLimit: 5000,
	prices: {
		'server.small': { per: 'month', amount: 672, label: 'db3 Server (1 GB)' },
		'server.medium': { per: 'month', amount: 2400, amounts: { gbp: 1900 }, label: 'db3 Server (4 GB)' },
		'addon.security-monitor': { per: 'day', amount: 10, label: 'Security monitor' },
		'domain.check': { per: 'use', amount: 2, label: 'Domain check' },
		'plan.pro': { per: 'month', amount: 2000, label: 'Pro plan' },
	},
	credits: {
		ai: {
			label: 'AI credits',
			packs: { 'ai-10': { amount: 1000, amounts: { gbp: 800 }, credits: 1000 }, 'ai-50': { amount: 5000, credits: 5200 } },
			autoTopUp: { below: 100, pack: 'ai-10' },
			fromCost: { minorPerCredit: 1, markup: 0.2 },
		},
	},
	plans: {
		pro: { label: 'Pro', price: 'plan.pro', credits: { ai: 2000 }, upfront: true },
		team: { label: 'Team', price: 'plan.pro', credits: { ai: 2000 } },
	},
};
