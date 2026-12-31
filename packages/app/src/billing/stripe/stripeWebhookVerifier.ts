import { createHmac, timingSafeEqual } from 'node:crypto';
import { BillingWebhookPayloadError, BillingWebhookSignatureError } from '../BillingErrors';
import type { AuthenticatedBillingWebhook, BillingWebhookVerifier } from '../contracts/BillingProvider';
import { normalizeStripeSnapshot } from './normalizeStripeSnapshot';
import { stripeWebhookLookups } from './stripeWebhookLookups';

/** Signing and optional lookup settings for a Stripe snapshot endpoint. */
export interface StripeWebhookOptions {
	readonly secret: string;
	readonly apiKey?: string;
	readonly apiOrigin?: string;
}

/** Verifies Stripe invoice, Checkout, card and reversal snapshots using the built-in HTTP client. */
export function stripeWebhookVerifier(options: StripeWebhookOptions): BillingWebhookVerifier {
	const { secret } = options;
	if (!secret || secret.trim() !== secret) throw new Error('Provide a nonempty Stripe webhook endpoint secret.');
	const lookups = options.apiKey ? stripeWebhookLookups(options.apiKey, options.apiOrigin) : undefined;
	/** Returns a verified event ID and defers Stripe lookups until billing requests them. */
	function authenticate(body: Buffer, header: string): AuthenticatedBillingWebhook {
		const snapshot = verifySnapshot(body, header, secret);
		if (typeof snapshot !== 'object' || !snapshot || !('id' in snapshot) || typeof snapshot.id !== 'string') {
			throw new BillingWebhookPayloadError();
		}
		return {
			eventId: snapshot.id,
			/** Normalizes a verified Stripe event when it needs a new receipt. */
			resolve: () => normalizeStripeSnapshot(snapshot, lookups),
		};
	}
	/** Resolves the signed event directly when a caller has no receipt store. */
	const verify: BillingWebhookVerifier = (body, header) => authenticate(body, header).resolve();
	return Object.assign(verify, { authenticate });
}

/** Authenticates the exact body before decoding the JSON or allowing a Stripe API lookup. */
function verifySnapshot(raw: Buffer, header: string, secret: string): unknown {
	const entries = header.split(',').map(part => {
		const entry = part.trim();
		const separator = entry.indexOf('=');
		return separator < 0 ? [] : [entry.slice(0, separator), entry.slice(separator + 1)];
	});
	const timestamps = entries.filter(([key]) => key === 't');
	const stamp = timestamps[0]?.[1] ?? '';
	const timestamp = Number(stamp);
	if (timestamps.length !== 1 || !/^\d+$/.test(stamp) || !Number.isSafeInteger(timestamp)
		|| Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) {
		throw new BillingWebhookSignatureError();
	}
	const expected = createHmac('sha256', secret).update(stamp + '.').update(raw).digest();
	const signed = entries.some(([key, candidate]) => key === 'v1' && typeof candidate === 'string' && /^[a-f0-9]{64}$/i.test(candidate)
		&& timingSafeEqual(expected, Buffer.from(candidate, 'hex')));
	if (!signed) throw new BillingWebhookSignatureError();
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)) as unknown;
	} catch {
		throw new BillingWebhookPayloadError();
	}
}
