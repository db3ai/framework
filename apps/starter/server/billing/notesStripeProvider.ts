import type { BillingProvider } from '@db3.ai/app/billing';

/** Loads the optional Stripe adapter for a Notes role explicitly configured to collect payments. */
export async function notesStripeProvider(): Promise<BillingProvider | undefined> {
	if (process.env.DB3_NOTES_INVOICE_PROVIDER !== 'stripe') return undefined;
	const key = process.env.DB3_NOTES_STRIPE_API_KEY;
	if (!key || key.trim() !== key) throw new Error('Provide a nonempty Stripe API key.');
	const adapterName = '@db3.ai/billing-stripe';
	const adapter = await import(adapterName) as {
		stripeBillingProvider(options: { secretKey: string; apiOrigin?: string }): BillingProvider;
	};
	const apiOrigin = process.env.DB3_NOTES_STRIPE_API_ORIGIN;
	return adapter.stripeBillingProvider({ secretKey: key, ...(apiOrigin ? { apiOrigin } : {}) });
}
