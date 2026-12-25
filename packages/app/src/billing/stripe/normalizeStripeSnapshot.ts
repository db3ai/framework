import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BillingWebhookPayloadError, BillingWebhookProviderError } from '../BillingErrors';
import type { BillingCard, BillingCheckoutPurchase, BillingProviderEvent } from '../contracts/BillingProvider';

/** Resolves the Stripe objects needed to normalize an already authenticated snapshot. */
export interface StripeWebhookLookups {
	setupIntent(id: string): Promise<unknown>;
	paymentMethod(id: string): Promise<unknown>;
	setDefaultCard(customer: string, method: string, idempotencyKey: string): Promise<unknown>;
	charge(id: string): Promise<unknown>;
	invoicePayments(paymentIntent: string): Promise<unknown>;
	/** Retrieves a Checkout Session with its card and promotion expanded. */
	checkoutSession?(id: string): Promise<unknown>;
	/** Retrieves a coupon when the Checkout Session contains only its ID. */
	coupon?(id: string): Promise<unknown>;
}

const id = z.string().min(1).max(255).refine(value => Boolean(value.trim()));
const reference = z.union([id, z.object({ id }).transform(value => value.id)]);
const resource = id.regex(/^[a-zA-Z0-9_:-]+$/);
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const envelopeSchema = z.object({
	id, type: id,
	data: z.object({ object: z.unknown().optional(), previous_attributes: z.object({ invoice_settings: z.unknown().optional() }).nullish() }).optional(),
});
const invoiceSchema = z.object({ id, customer: reference, amount_paid: minor.nullish(), last_finalization_error: z.object({ message: z.string().nullish() }).nullish() });
const setupSessionSchema = z.object({ mode: z.string().optional(), customer: reference.nullish(), setup_intent: reference.nullish() });
const metadata = z.record(z.string(), z.string()).nullish();
const checkoutSnapshot = setupSessionSchema.extend({ id: id.optional(), metadata });
const coupon = z.object({ id, metadata });
const couponRef = z.union([id, coupon]);
const promotion = z.object({ promotion: z.object({ coupon: couponRef.nullish() }).nullish() });
const paidCheckout = z.object({
	id, mode: z.string(), status: z.string().nullable(), payment_status: z.string(),
	customer: reference.nullish(), invoice: reference.nullish(), amount_total: minor.nullish(), metadata,
	payment_intent: z.union([id, z.object({ payment_method: reference.nullish() })]).nullish(),
	discounts: z.array(z.object({ coupon: couponRef.nullish(), promotion_code: z.union([id, promotion]).nullish() })).nullish(),
});
const creditKey = /^[a-z0-9][a-z0-9._-]{0,119}$/;
const maxPackCredits = 0xffffffff;
const customerSchema = z.object({ id, invoice_settings: z.object({ default_payment_method: reference.nullish() }).nullish() });
const setupIntentSchema = z.object({ payment_method: reference.nullish() });
const methodSchema = z.object({ id, card: z.object({ brand: id.max(40), last4: z.string().regex(/^\d{4}$/), exp_month: z.number().int().min(1).max(12), exp_year: z.number().int().min(1).max(9999), fingerprint: id.nullish(), country: z.string().length(2).nullish() }) });
const disputeSchema = z.object({ charge: reference, amount: minor });
const warningSchema = z.object({ charge: reference });
const chargeSchema = z.object({ customer: reference.nullish(), payment_intent: reference.nullish(), amount_refunded: minor.optional() });
const paymentsSchema = z.object({ data: z.array(z.object({ invoice: reference })) });

type Envelope = z.infer<typeof envelopeSchema>;

/** Maps a verified event before the billing service begins a database transaction. */
export async function normalizeStripeSnapshot(snapshot: unknown, lookups?: StripeWebhookLookups): Promise<BillingProviderEvent> {
	const event = snapshotData(envelopeSchema, snapshot);
	const object = event.data?.object;
	const ignored = { eventId: event.id, type: 'ignored', customerId: '', providerType: event.type } as const;
	if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
		const invoice = snapshotData(invoiceSchema, object);
		const base = { eventId: event.id, customerId: invoice.customer, providerId: invoice.id };
		return event.type === 'invoice.paid' ? { ...base, type: 'charge.paid', amount: invoice.amount_paid ?? 0 }
			: { ...base, type: 'charge.failed', reason: invoice.last_finalization_error?.message || 'payment failed' };
	}
	if (!lookups) return ignored;
	switch (event.type) {
		case 'checkout.session.completed': {
			const session = snapshotData(checkoutSnapshot, object);
			if (session.mode === 'payment' && (session.metadata?.db3_credits || session.metadata?.db3_plan)) {
				return await checkoutPayment(event.id, session, lookups) ?? ignored;
			}
			return await setupCard(event.id, session, lookups) ?? ignored;
		}
		case 'customer.updated': return await updateCard(event, lookups) ?? ignored;
		case 'charge.refunded':
		case 'charge.dispute.created':
		case 'radar.early_fraud_warning.created': return await reversal(event, lookups) ?? ignored;
		default: return ignored;
	}
}

/** Resolves a setup session's card and sets the default with a stable provider idempotency key. */
async function setupCard(eventId: string, session: z.infer<typeof setupSessionSchema>, lookups: StripeWebhookLookups): Promise<BillingProviderEvent | undefined> {
	if (session.mode !== 'setup' || !session.customer || !session.setup_intent) return undefined;
	const customer = snapshotData(resource, session.customer);
	const intent = snapshotData(resource, session.setup_intent);
	const setup = lookupData(setupIntentSchema, await lookups.setupIntent(intent));
	if (!setup.payment_method) return undefined;
	const method = lookupData(resource, setup.payment_method);
	const card = await paymentCard(lookups, method);
	const key = 'db3:setup:' + createHash('sha256').update(intent).digest('hex');
	await lookups.setDefaultCard(customer, method, key);
	return { eventId, type: 'card.saved', customerId: customer, card };
}

/** Resolves a completed pack or plan, including no-cost Checkout sessions. */
async function checkoutPayment(eventId: string, snapshot: z.infer<typeof checkoutSnapshot>, lookups: StripeWebhookLookups): Promise<BillingProviderEvent | undefined> {
	if (!lookups.checkoutSession) return undefined;
	const checkoutId = snapshotData(resource, snapshot.id);
	const session = lookupData(paidCheckout, await lookups.checkoutSession(checkoutId));
	if (session.id !== checkoutId || session.mode !== 'payment' || snapshot.customer && session.customer !== snapshot.customer) {
		throw new BillingWebhookProviderError();
	}
	if (session.status !== 'complete' || (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required')) return undefined;
	const customerId = lookupData(resource, session.customer);
	const amount = lookupData(minor, session.amount_total);
	if (amount !== 0 && (session.payment_status === 'no_payment_required' || !session.invoice)) throw new BillingWebhookProviderError();
	const providerId = snapshotData(id, session.invoice ?? `checkout:${checkoutId}`);
	const purchase = checkoutPurchase(session.metadata, snapshot.metadata?.db3_plan);
	const bonusCredits = await checkoutBonus(session, lookups);
	const method = typeof session.payment_intent === 'object' ? session.payment_intent?.payment_method : undefined;
	let card: BillingCard | null = null;
	if (method) {
		card = await paymentCard(lookups, lookupData(resource, method));
		const key = 'db3:checkout:' + createHash('sha256').update(checkoutId).digest('hex');
		await lookups.setDefaultCard(customerId, method, key);
	}
	return { eventId, customerId, type: 'checkout.paid', checkoutId, providerId, amount, purchase, card, bonusCredits };
}

/** Keeps the signed plan selection and verifies the metadata that identifies the purchase. */
function checkoutPurchase(metadata: z.infer<typeof paidCheckout>['metadata'], expectedPlan?: string): BillingCheckoutPurchase {
	const plan = metadata?.db3_plan || undefined;
	if (plan !== (expectedPlan || undefined)) throw new BillingWebhookPayloadError();
	if (plan) {
		if (!creditKey.test(plan) || metadata?.db3_credits) throw new BillingWebhookPayloadError();
		return { plan };
	}
	const bucket = metadata?.db3_bucket ?? '';
	const credits = packCredits(metadata?.db3_credits);
	const wallet = metadata?.db3_wallet || null;
	if (!credits || !creditKey.test(bucket)) throw new BillingWebhookPayloadError();
	if (wallet !== null) snapshotData(id.max(191), wallet);
	return { bucket, wallet, credits };
}

/** Sums any credit bonus on the applied promotion coupons. */
async function checkoutBonus(session: z.infer<typeof paidCheckout>, lookups: StripeWebhookLookups): Promise<number> {
	let total = 0;
	for (const discount of session.discounts ?? []) {
		const code = discount.promotion_code;
		const ref = discount.coupon ?? (code && typeof code === 'object' ? code.promotion?.coupon : undefined);
		if (!ref) continue;
		if (typeof ref === 'string' && !lookups.coupon) throw new BillingWebhookProviderError();
		const source = typeof ref === 'string' ? lookupData(coupon, await lookups.coupon!(snapshotData(resource, ref))) : ref;
		total += packCredits(source.metadata?.db3_credits);
		if (total > maxPackCredits) throw new BillingWebhookPayloadError();
	}
	return total;
}

/** Reads the positive decimal credit quantity shared by the three Checkout adapters. */
function packCredits(input: string | undefined): number {
	const text = input?.trim() ?? '';
	const credits = /^\d+$/.test(text) ? Number(text) : 0;
	return Number.isSafeInteger(credits) && credits <= maxPackCredits ? credits : 0;
}

/** Uses the changed default card snapshot, resolving its display information when present. */
async function updateCard(event: Envelope, lookups: StripeWebhookLookups): Promise<BillingProviderEvent | undefined> {
	if (event.data?.previous_attributes?.invoice_settings == null) return undefined;
	const customer = snapshotData(customerSchema, event.data.object);
	const method = customer.invoice_settings?.default_payment_method;
	const base = { eventId: event.id, customerId: customer.id };
	if (!method) return { ...base, type: 'card.removed' };
	return { ...base, type: 'card.saved', card: await paymentCard(lookups, snapshotData(resource, method)) };
}

/** Maps a Stripe payment method to the display and private identity fields billing uses. */
async function paymentCard(lookups: StripeWebhookLookups, method: string): Promise<BillingCard> {
	const result = lookupData(methodSchema, await lookups.paymentMethod(method));
	if (result.id !== method) throw new BillingWebhookProviderError();
	const card = result.card;
	return { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year, fingerprint: card.fingerprint ?? result.id, country: card.country ?? null };
}

/** Locates the invoice payment before emitting a refund, dispute or fraud warning. */
async function reversal(event: Envelope, lookups: StripeWebhookLookups): Promise<BillingProviderEvent | undefined> {
	const object = event.data?.object;
	let charge: z.infer<typeof chargeSchema>;
	let disputedAmount: number | undefined;
	if (event.type === 'charge.refunded') {
		charge = snapshotData(chargeSchema, object);
	} else {
		const dispute = event.type === 'charge.dispute.created' ? snapshotData(disputeSchema, object) : undefined;
		const notice = dispute ?? snapshotData(warningSchema, object);
		disputedAmount = dispute?.amount;
		charge = lookupData(chargeSchema, await lookups.charge(snapshotData(resource, notice.charge)));
	}
	if (!charge.customer || !charge.payment_intent) return undefined;
	const payments = lookupData(paymentsSchema, await lookups.invoicePayments(charge.payment_intent));
	const providerId = payments.data[0]?.invoice;
	if (!providerId) return undefined;
	const base = { eventId: event.id, customerId: charge.customer, providerId };
	if (event.type === 'charge.refunded') return { ...base, type: 'charge.refunded', amount: snapshotData(minor, charge.amount_refunded) };
	if (disputedAmount !== undefined) return { ...base, type: 'charge.disputed', amount: disputedAmount };
	return { ...base, type: 'charge.fraud_warning' };
}

/** Parses authenticated caller data with a safe invalid-payload error. */
function snapshotData<T>(schema: z.ZodType<T>, input: unknown): T {
	const result = schema.safeParse(input);
	if (!result.success) throw new BillingWebhookPayloadError();
	return result.data;
}

/** Parses Stripe API data with a safe retryable lookup error. */
function lookupData<T>(schema: z.ZodType<T>, input: unknown): T {
	const result = schema.safeParse(input);
	if (!result.success) throw new BillingWebhookProviderError();
	return result.data;
}
