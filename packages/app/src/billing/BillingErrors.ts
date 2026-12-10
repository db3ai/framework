/** The owner has no saved card, or the provider is not configured. */
export class BillingNotSetUpError extends Error {
	constructor(readonly ownerId: string, message = `Billing is not set up for ${ownerId}.`) {
		super(message);
		this.name = 'BillingNotSetUpError';
	}
}

/** A credit spend or hold was refused because too few credits are available in the wallet. */
export class BillingCreditsExhaustedError extends Error {
	constructor(readonly ownerId: string, readonly bucket: string, readonly balance: number, readonly topUpStarted: boolean, readonly wallet: string | null = null) {
		super(`Not enough ${bucket} credits for ${ownerId}${wallet ? ` (${wallet})` : ''}: ${balance} available${topUpStarted ? '; a top-up has started' : ''}.`);
		this.name = 'BillingCreditsExhaustedError';
	}
}

/** A webhook's signature did not verify; answer 400 and do not retry. */
export class BillingWebhookSignatureError extends Error {
	constructor(message = 'The billing webhook signature did not verify.') {
		super(message);
		this.name = 'BillingWebhookSignatureError';
	}
}

/** The owner's currency cannot change: a charge or checkout already reached the provider in `currency`. */
export class BillingCurrencyLockedError extends Error {
	constructor(readonly ownerId: string, readonly currency: string) {
		super(`${ownerId} already pays in ${currency.toUpperCase()}; the currency cannot change after the first payment.`);
		this.name = 'BillingCurrencyLockedError';
	}
}
