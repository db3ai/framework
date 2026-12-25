# Billing

Configure prices in `db3/billing.json` and provider secrets in the environment.
`@db3.ai/billing-stripe` implements `BillingProvider`.

```json
{
	"currency": "usd",
	"graceDays": 3,
	"newAccountSpendLimit": 5000,
	"prices": {
		"server.small": { "per": "month", "amount": 600, "label": "db3 Server (1 GB)" },
		"addon.security-monitor": { "per": "day", "amount": 10, "label": "Security monitor" },
		"domain.check": { "per": "use", "amount": 2, "label": "Domain check" },
		"plan.pro": { "per": "month", "amount": 2000, "label": "Pro plan" }
	},
	"credits": {
		"ai": {
			"label": "AI credits",
			"packs": { "ai-10": { "amount": 1000, "credits": 1000 } },
			"autoTopUp": { "below": 100, "pack": "ai-10" },
			"fromCost": { "minorPerCredit": 1, "markup": 0.2 }
		}
	},
	"plans": {
		"pro": { "label": "Pro", "price": "plan.pro", "credits": { "ai": 2000 } }
	}
}
```

Amounts use minor units. `platformFee` applies once per billed month.
`previewInvoice` reads usage and `invoicePeriod` saves the invoice.
`invoices` lists charges.

`checkSpend` takes a signed monthly change. `setSpendLimit` accepts a limit
or `null` to restore the default.

| Price per | Charged as |
| --- | --- |
| `month` | Started hours at `amount / 672`, capped at `amount` per resource per month. |
| `day` | Each UTC day the resource ran. |
| `use` | `quantity * amount`, each `key` counted once. |

```ts
import { stripeBillingProvider } from '@db3.ai/billing-stripe';

const application = new App({ billing: { provider: stripeBillingProvider() } });

const check = await app().billing.checkSpend(org.id, app().billing.config.prices['server.small'].amount);
if (!check.allowed) return check;

await app().billing.startUsage({ ownerId: org.id, resourceId: server.id, price: 'server.small' });
await app().billing.stopUsage({ ownerId: org.id, resourceId: server.id });

// Run monthly and reuse the period for retries.
await app().billing.invoicePeriod({ start: lastMonthStart, end: thisMonthStart });

```

## Receive signed invoice events

Pass the raw body, signature header and `stripeWebhookVerifier({ secret, apiKey })`
to `handleWebhook` for Stripe invoices, cards, Checkout and reversals.
`replayWebhook` retries saved receipts.

## Plans

A plan accrues its `month` price hourly and refills credits monthly. Set
`plan: null` to cancel future charges and refills. Issued credits last
through their period, including after resubscription.

```ts
await app().billing.setPlan({ ownerId: org.id, plan: 'pro' });
await app().billing.activePlan(org.id);
```

Set `"upfront": true` on the plan to collect the first month through
Checkout. Verified payment grants credits, including with a 100% code.
Metering starts the same UTC day and minute next month, clamped to its
last day. Keep `onPlanStarted` idempotent for retries after commit.

```ts
const url = await app().billing.planCheckoutUrl({ ownerId: org.id, plan: 'pro', name: org.name, email, returnUrl });
app().billing.onPlanStarted(async ({ ownerId, plan }) => { await setUpWhatThePlanIncludes(ownerId, plan); });
```

## Credits

Buy a configured pack with `packCheckoutUrl`. Verified Checkout grants the
pack to the selected wallet, including with a 100% discount. Refunds revoke
the pack grant and retain the separate coupon grant.

Use `canStart` and `spendForAdmission` to check standing before a debit.
Retries reuse the receipt. `settle` records usage even after suspension.

- The **owner** holds the card, invoices and standing.
- A **wallet** partitions credits, such as `website:42`. Omit it for the default.
- A **bucket**, such as `ai`, names a purpose in `db3/billing.json`.
- A **grant** provides credits and can expire.
- A **spend** records a debit under its `source` for Usage pages.

Spending uses the soonest-expiring credits first, then permanent credits.

```ts
const org = { ownerId: organization.id, bucket: 'ai' };

if (!await app().billing.credits.canStart(org)) throw new AppRouteError(402, 'Out of AI credits.');

// A coupon or sign-up gift. Without expiresAt it lasts until spent.
await app().billing.credits.grant({ ...org, credits: 500, key: `coupon:${coupon.id}`, source: 'coupon', expiresAt: trialEnds });

// First access adds the monthly grant.
await app().billing.credits.setAllowance({ ...org, allowance: { credits: 2000 } });

// Reuse the key on retries. Use overdraw for completed work.
await app().billing.credits.spend({ ...org, credits: 12, key: `export:${job.id}`, source: 'exports' });

const total = app().billing.credits.forCost('ai', run.costCents);
await app().billing.credits.settle({ ...org, key: `ai-run:${run.id}`, total, source: 'studio' });

await app().billing.credits.refund(`export:${job.id}`);

// Reuse the purchase key after an interrupted saved-card payment.
await app().billing.credits.buy({ ...org, pack: 'ai-10', key: purchaseId });
await app().billing.credits.setAutoTopUp({ ...org, pack: 'ai-10' }); // refill below autoTopUp.below after opt-in

await app().billing.credits.balance(org);
await app().billing.credits.usage(organization.id); // this month, per wallet, bucket and source
```

### Wallets

Give each site its own credits on the organization's bill.

```ts
const site = { ownerId: organization.id, wallet: `website:${website.id}`, bucket: 'articles' };
await app().billing.credits.setAllowance({ ...site, allowance: { credits: plan.articles, anchor: subscription.startedAt } });
await app().billing.credits.spend({ ...site, credits: 1, key: `article:${article.id}`, source: 'articles' });
await app().billing.credits.refund(`article:${article.id}`); // the article failed
```

An allowance renews in calendar months or from its `anchor`. Set
`firstPeriod: 'prorated'` for a partial starting period.

`pauseAllowance(ref)` stops refills and keeps existing grants.
`resumeAllowance(ref)` prorates the current period.

### Holds

A hold lowers `available` until the key is spent, settled, released or expires.

```ts
await app().billing.credits.hold({ ...org, credits: 40, key: `render:${job.id}`, until: inOneHour });
// ...the work runs...
await app().billing.credits.spend({ ...org, credits: 31, key: `render:${job.id}`, source: 'renders' }); // ends the hold
```

AI agents hold before every provider call when `ai.credits` is on; see the AI README.

## Rules

- A failed invoice starts `graceDays` of paid access. Disputes and fraud
  warnings suspend access and reverse pack credits. Spent credits become debt.
- `setSpendLimit` overrides `newAccountSpendLimit`, which ends at first payment.
- `setComplimentary` settles locally at $0.
- Provider calls use idempotency keys outside transactions. Verified events
  are saved before application.

## Tables

Register `billingModels` in the app's `server/database/models.ts`:
`billing_accounts`, `billing_usage_spans`, `billing_uses`, `billing_charges`,
`billing_credit_grants`, `billing_credit_spends`, `billing_credit_allowances`,
`billing_credit_holds`, `billing_events`.

Depends on the database service only.
