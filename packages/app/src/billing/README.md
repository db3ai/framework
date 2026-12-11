# Billing

`@db3.ai/app/billing` bills an owner (an app id such as an organization) for
usage, with one invoice a month to a saved card, prepaid credit buckets and a
spend limit. Prices live in the checked-in `db3/billing.json`; the environment
holds only provider secrets. The payment provider sits behind the
`BillingProvider` port: `@db3.ai/billing-stripe` implements it.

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

Amounts are whole minor units (cents, pence) of the main `currency`. Optional `platformFee` `{ amount, label }` adds one line to any charged month.

## Currencies

`currency` is the main currency: every amount in the file is written in it, and AI costs,
`fromCost` and `newAccountSpendLimit` work in it. `currencies` lists the others
owners may pay in, each with a `rate` (one main unit in that currency) and the `countries`
(ISO 3166) whose owners start in it. Any price, pack or `platformFee` may set a hand-picked
amount per currency in `amounts`; anything else converts at the rate and rounds to a whole
minor unit, so a $12 server is £9.60 at 0.8 and ¥1,800 at 150.

```json
{
	"currency": "usd",
	"currencies": {
		"gbp": { "rate": 0.8, "countries": ["GB", "IM", "JE", "GG"] },
		"eur": { "rate": 0.92, "countries": ["IE", "FR", "DE"] }
	},
	"prices": {
		"server.small": { "per": "month", "amount": 1200, "amounts": { "gbp": 900 }, "label": "db3 Server (2 GB)" }
	},
	"credits": {
		"ai": { "label": "AI credits", "packs": { "ai-10": { "amount": 1000, "amounts": { "gbp": 800 }, "credits": 1000 } } }
	}
}
```

Each owner pays in one currency. Pick it when the owner is created, for example from the
visitor's country, and let them change it until they first pay:

```ts
await app().billing.setCurrency({ ownerId: org.id, currency: app().billing.currencyForCountry(request.headers['cf-ipcountry']) });

const { currency, currencyLocked } = await app().billing.summary(org.id);
const serverPrice = amountIn(app().billing.config, app().billing.config.prices['server.small'], currency); // 900 pence
```

The currency locks when the first charge or checkout reaches the provider, because a Stripe
customer pays in one currency; `setCurrency` then throws `BillingCurrencyLockedError`.
Complimentary accounts never lock. `summary`, `previewInvoice`, invoices and `checkSpend`
answer in the owner's currency. Give `checkSpend` a price key (`{ price, replaces }`) so it counts
the owner's own price; a plain number is a main-currency amount converted at the rate. Credits have no currency: a pack costs its amount in the owner's currency and
grants the same credits everywhere.

`previewInvoice(ownerId)` is this month so far; `invoices(ownerId)` lists charges.

| Price per | Charged as |
| --- | --- |
| `month` | Started hours at `amount / 672`, capped at `amount` per resource per month (a server). |
| `day` | Each UTC day the resource was on at any time (a switch-on add-on). |
| `use` | `quantity * amount`, each `key` counted once. |

```ts
import { stripeBillingProvider } from '@db3.ai/billing-stripe';

const application = new App({ billing: { provider: stripeBillingProvider() } });

// A new owner pays up front: one checkout buys a credit pack and saves the card. Promotion codes
// are accepted. Nothing is recorded until it is paid; then the pack's credits and the card arrive.
if (!await app().billing.hasBilling(org.id)) return { checkoutUrl: await app().billing.packCheckoutUrl({ ownerId: org.id, bucket: 'ai', pack: 'ai-10', name: org.name, email, returnUrl }) };

// Before creating a server: card, standing and spend limit.
const check = await app().billing.checkSpend(org.id, { price: 'server.small' }); // a resize adds replaces: 'server.tiny'
if (!check.allowed) return { setupUrl: await app().billing.cardSetupUrl({ ownerId: org.id, name: org.name, email, returnUrl }) };

await app().billing.startUsage({ ownerId: org.id, resourceId: server.id, price: 'server.small' });
await app().billing.startUsage({ ownerId: org.id, resourceId: server.id, price: 'server.medium' }); // resize
await app().billing.stopUsage({ ownerId: org.id, resourceId: server.id }); // destroy

// Monthly, from the scheduler: charge last month. Safe to run again.
await app().billing.invoicePeriod({ start: lastMonthStart, end: thisMonthStart });

// Webhook route: pass the raw body and signature header.
await app().billing.handleWebhook(rawBody, signature);
```

## Plans

A plan is one monthly price that brings monthly credits, like Replit or Base44: Pro at $20 with
2,000 AI credits that refill every month. Its `price` is a `month` price, so it lands on the
owner's one monthly invoice, and a plan started or changed mid-month is billed for the hours it ran.

```ts
await app().billing.setPlan({ ownerId: org.id, plan: 'pro' });
await app().billing.setPlan({ ownerId: org.id, plan: null }); // cancel: price stops, no more monthly credits
(await app().billing.summary(org.id)).plan; // 'pro'
```

Whether a plan's first month is paid up front is the plan's own setting. Mark it `"upfront": true`
in `db3/billing.json` and send the owner to a plan checkout instead of calling `setPlan`; plans
without it (the default) start with `setPlan` and their first month is on the monthly invoice.

```json
"plans": { "pro": { "label": "Pro", "price": "plan.pro", "credits": { "ai": 2000 }, "upfront": true } }
```

The checkout charges the plan's price
once, saves the card and accepts promotion codes; a 100% code starts the plan with no card. When
the provider reports it paid, the plan starts with its credits at once and its price billed from a
month later, so the paid month is never invoiced again. `onPlanStarted` runs your code then, such as
setting up what the plan includes; a listener that throws fails the webhook so the provider sends it
again, so make it safe to run twice.

```ts
const url = await app().billing.planCheckoutUrl({ ownerId: org.id, plan: 'pro', name: org.name, email, returnUrl });
app().billing.onPlanStarted(async ({ ownerId, plan }) => { await setUpWhatThePlanIncludes(ownerId, plan); });
```

Changing plan changes the monthly credits from the next month; this month's credits stay as granted,
and cancelling then choosing a plan again in the same month does not refill it.

## Credits

`app().billing.credits` holds prepaid credits. Every change has a `key`, so a retry applies once.

- **Owner** pays: the card, invoices and standing belong to it.
- **Wallet** splits an owner's credits when the app needs to, such as `website:42`. Leave it out
  and the owner has one wallet. Users never see the word; show your own labels.
- **Bucket** is what credits are for, from `credits` in `db3/billing.json`, such as `ai`.
- **Grant** is credits arriving (a pack, coupon, monthly allowance, admin). It may expire.
- **Spend** is credits leaving, named by a `source` (an app id or agent name) for Usage pages.

Spending takes the soonest-expiring credits first, so this month's allowance goes before packs,
which never expire.

```ts
const org = { ownerId: organization.id, bucket: 'ai' };

// Before starting work: credits above 0, or complimentary, and not suspended.
if (!await app().billing.credits.canStart(org)) throw new AppRouteError(402, 'Out of AI credits.');

// A coupon or sign-up gift. Without expiresAt it lasts until spent.
await app().billing.credits.grant({ ...org, credits: 500, key: `coupon:${coupon.id}`, source: 'coupon', expiresAt: trialEnds });

// Use-or-lose monthly credits. No scheduler: each month's grant is added the first time anything
// reads or spends the wallet in that month. Plans set this for you.
await app().billing.credits.setAllowance({ ...org, allowance: { credits: 2000 } });

// Spend once per key; throws BillingCreditsExhaustedError when too few are available.
// overdraw records work that already ran even past zero; the next grant pays it back.
await app().billing.credits.spend({ ...org, credits: 12, key: `export:${job.id}`, source: 'exports' });

// Work whose cost grows as it runs: bring the key up to a total; only the difference is spent.
// AI agents do this themselves with ai.credits.
const total = app().billing.credits.forCost('ai', run.costCents); // fromCost: minorPerCredit + markup
await app().billing.credits.settle({ ...org, key: `ai-run:${run.id}`, total, source: 'studio' });

// Failed work: give the credits back to the grants that paid them.
await app().billing.credits.refund(`export:${job.id}`);

// Packs bought with the saved card; credits arrive when the charge is paid.
await app().billing.credits.buy({ ...org, pack: 'ai-10' });
await app().billing.credits.setAutoTopUp({ ...org, pack: 'ai-10' }); // buy when below autoTopUp.below

await app().billing.credits.balance(org);
// { available: 2380, monthly: { credits: 2000, left: 1380, endsAt }, extra: 1000, held: 0, owed: 0 }
await app().billing.credits.usage(organization.id); // this month, per wallet, bucket and source
```

### Wallets

An app that sells a plan per website gives each website its own credits on the organization's one bill:

```ts
const site = { ownerId: organization.id, wallet: `website:${website.id}`, bucket: 'articles' };
await app().billing.credits.setAllowance({ ...site, allowance: { credits: plan.articles, anchor: subscription.startedAt } });
await app().billing.credits.spend({ ...site, credits: 1, key: `article:${article.id}`, source: 'articles' });
await app().billing.credits.refund(`article:${article.id}`); // the article failed
```

An allowance counts its months from `anchor` when given (such as the app's own subscription date),
otherwise in calendar months, which is the owner's invoice month. A wallet that starts mid-period
gets the full allowance for that first part, or a share with `firstPeriod: 'prorated'`.

`pauseAllowance(ref)` stops monthly credits, for a paused plan; credits already granted keep their
expiry. `resumeAllowance(ref)` starts them again with a share for the rest of the period.

### Holds

A hold sets credits aside for running work, so ten parallel runs cannot all start on the same last
50 credits. It is never a charge: it lowers `available` until the same key is spent or settled,
`release(key)` is called, or `until` passes.

```ts
await app().billing.credits.hold({ ...org, credits: 40, key: `render:${job.id}`, until: inOneHour });
// ...the work runs...
await app().billing.credits.spend({ ...org, credits: 31, key: `render:${job.id}`, source: 'renders' }); // ends the hold
```

AI agents hold before every provider call when `ai.credits` is on; see the AI README.

## Rules

- Usage is worked out at invoice time from spans and uses; nothing meters on a timer.
- A failed invoice makes the account `past_due`; paid work keeps running for
  `graceDays`, then `hasBilling()` is false. A dispute or fraud warning
  suspends at once and takes back what is left of a credit pack it paid for; what was already
  spent from that pack becomes owed.
- `newAccountSpendLimit` applies until the first invoice is paid; set
  `BillingAccount.spendLimit` to override one account.
- `setComplimentary({ ownerId, complimentary: true })`: no card or limit; charges are recorded
  as usual and paid at $0 without the provider, like a 100% coupon.
- Provider calls never run inside a database transaction. Every write carries
  an idempotency key; webhooks are stored in `billing_events` before they are
  applied, and each provider event applies once.

## Tables

Register `billingModels` in the app's `server/database/models.ts`:
`billing_accounts`, `billing_usage_spans`, `billing_uses`, `billing_charges`,
`billing_credit_grants`, `billing_credit_spends`, `billing_credit_allowances`,
`billing_credit_holds`, `billing_events`.

Depends on the database service only.
