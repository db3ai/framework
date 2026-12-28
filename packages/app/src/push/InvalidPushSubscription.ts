/** The supplied endpoint or browser keys cannot be used for Web Push. */
export class InvalidPushSubscription extends Error {
	/** Reports a safe failure without retaining the endpoint or key material. */
	constructor() { super('Invalid push subscription.'); }
}
