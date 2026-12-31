# @db3.ai/billing-stripe

Stripe provider for [`@db3.ai/app/billing`](../app/src/billing/README.md).

Build the private adapter archive from the framework workspace before installing
it in a standalone application.

```sh
npm run framework:package -- --package billing-stripe
npm pack ./dist/framework-packages/billing-stripe
```

Install the resulting tarball with the matching framework release.

```ts
import { App } from '@db3.ai/app';
import { stripeBillingProvider } from '@db3.ai/billing-stripe';

export const application = new App({ billing: { provider: stripeBillingProvider() } });
```

Secrets only, from the environment: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.
Prices are not created in Stripe; each charge is a Stripe invoice built from
`db3/billing.json` amounts, so price changes need no Stripe setup. Each charge and checkout
uses the owner's currency (see `currencies` in the billing README); Stripe keeps a customer
to one currency, which is why the framework locks it at the first payment.

- Cards are saved with Checkout in setup mode and set as the customer's default card.
- `planCheckoutUrl` is the same Checkout for a plan's first month, with `db3_plan` in its
  metadata, so the paid event names the plan.
- `packCheckoutUrl` is Checkout in payment mode: it buys one credit pack, saves the card
  as the default for later invoices, and accepts promotion codes. A coupon with
  `db3_credits` in its metadata adds that many credits on top of the pack. Stripe
  turns the payment into an invoice, so refunds and disputes work as for any charge.
- Usage invoices and credit packs are invoices paid off-session; a 3DS request
  returns `pending` with the hosted invoice page.
- Webhook events used: `checkout.session.completed`, `customer.updated`,
  `invoice.paid`, `invoice.payment_failed`, `charge.refunded`,
  `charge.dispute.created`, `radar.early_fraud_warning.created`. Others are
  stored and ignored. Setup-mode Checkout uses a stable key when setting
  the default card. The provider shares the saved-card, invoice and reversal
  mappings with `stripeWebhookVerifier` in `@db3.ai/app/billing`.
