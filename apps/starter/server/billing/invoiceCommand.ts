import { readFile } from 'node:fs/promises';
import { Billing, type BillingChargeResult, type BillingProvider } from '@db3.ai/app/billing';
import { defineCommand } from '@db3.ai/app/cli';
import { app } from '@db3.ai/app/server';
import { billingTime } from './usageCommands';
import { notesStripeProvider } from './notesStripeProvider';
import { registerNotesPlanStarted } from './notesPlanStarted';

type InvoiceInput =
	| { action: 'card-setup'; owner: string; at: string; name: string; email: string; returnUrl: string }
	| { action: 'portal'; owner: string; returnUrl: string }
	| { action: 'plan'; owner: string }
	| { action: 'set-plan'; owner: string; at: string; plan: string | null; billFrom?: string }
	| { action: 'plan-checkout'; owner: string; at: string; plan: string; name: string; email: string; returnUrl: string }
	| { action: 'pack-checkout'; owner: string; at: string; name: string; email: string; returnUrl: string; bucket: string; pack: string; wallet?: string }
	| { action: 'pack-buy'; owner: string; at: string; bucket: string; pack: string; wallet?: string; key?: string; payment?: BillingChargeResult; dropResponse?: boolean }
	| { action: 'credit-purchases'; owner: string }
	| { action: 'configure'; owner: string; at: string; savedCard?: boolean; complimentary?: boolean }
	| { action: 'close'; at: string; start: string; end: string; payment?: BillingChargeResult; dropResponse?: boolean }
	| { action: 'history'; owner: string }
	| { action: 'event'; owner: string; at: string; payment: BillingChargeResult }
	| { action: 'account'; owner: string; at: string }
	| { action: 'spend'; owner: string; at: string; monthly: number }
	| { action: 'limit'; owner: string; at: string; limit: number | null }
	| { action: 'replay-webhook'; eventId: string; at: string }
	| { action: 'adjust'; owner: string; at: string; providerId: string; adjustment: 'refunded' | 'disputed' | 'fraud_warning' };

/** Rejects provider features outside the metered Notes invoice example. */
async function unsupported(): Promise<never> {
	throw new Error('This Notes example simulates metered invoices and card setup.');
}

/** Creates a local simulator without reading provider credentials or connecting to a payment network. */
function simulatedProvider(input: InvoiceInput, calls: Parameters<BillingProvider['chargeInvoice']>[0][]): BillingProvider {
	return {
		/** Maps the fixture owner (sent as the customer name) to a stable synthetic customer. */
		async createCustomer({ name }) { return { customerId: 'notes:' + name }; },
		/** The fixture saves the synthetic card through the normal provider event contract. */
		async cardSetupUrl() { return { url: 'https://notes.example.test/card' }; },
		packCheckoutUrl: unsupported,
		planCheckoutUrl: unsupported,
		portalUrl: unsupported,
		/** Returns the scripted outcome for one saved-card purchase. */
		async chargeOnce(charge) {
			if (input.action === 'pack-buy' && input.dropResponse) throw new Error('simulated lost invoice response for ' + charge.idempotencyKey);
			if (input.action !== 'pack-buy' || !input.payment) throw new Error('supply a simulated Notes invoice payment');
			return input.payment;
		},
		parseWebhook: unsupported,
		/** Records the frozen billable inputs and returns the scripted outcome for this attempt. */
		async chargeInvoice(charge) {
			const captured = { ...charge };
			delete captured.providerId;
			delete captured.bindDraft;
			calls.push(captured);
			if (input.action === 'close' && input.dropResponse) throw new Error('simulated lost invoice response for ' + charge.idempotencyKey);
			if (input.action !== 'close' || !input.payment) throw new Error('supply a simulated Notes invoice payment');
			return input.payment;
		},
	};
}

/** Checks the server-selected return page before opening or provisioning a hosted session. */
function billingReturnUrl(value: string): string {
	let url: URL;
	try { url = new URL(value); } catch { throw new Error('Provide an HTTP or HTTPS billing return URL.'); }
	if (value.length > 2048 || url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
		throw new Error('Provide an HTTP or HTTPS billing return URL.');
	}
	return value;
}

/** Runs the normal billing service against either the simulator or an explicitly selected Stripe adapter. */
export const invoiceCommand = defineCommand({
	name: 'notes:invoices',
	description: 'Run the Notes metered invoice lifecycle with the simulator or Stripe.',
	parameters: [{ name: 'input', required: true }],
	/** Applies one trusted operation and restricts synthetic outcomes to simulation mode. */
	async handle({ input: path }) {
		const simulate = process.env.DB3_NOTES_INVOICE_SIMULATION === '1';
		const stripe = process.env.DB3_NOTES_INVOICE_PROVIDER === 'stripe';
		if (simulate === stripe) throw new Error('Select DB3_NOTES_INVOICE_SIMULATION=1 or DB3_NOTES_INVOICE_PROVIDER=stripe.');
		const input = JSON.parse(await readFile(path!, 'utf8')) as InvoiceInput;
		if (stripe && (input.action === 'event' || input.action === 'adjust'
			|| input.action === 'configure' && input.savedCard !== undefined || (input.action === 'close' || input.action === 'pack-buy') && (input.payment || input.dropResponse))) {
			throw new Error('Synthetic billing outcomes require Notes simulation mode.');
		}
		const calls: Parameters<BillingProvider['chargeInvoice']>[0][] = [];
		const at = input.action === 'history' || input.action === 'portal' || input.action === 'credit-purchases' || input.action === 'plan' ? new Date() : billingTime(input.at);
		const billing = new Billing({ config: app().billing.config,
			provider: simulate ? simulatedProvider(input, calls) : await notesStripeProvider(), now: () => at });
		switch (input.action) {
			case 'plan':
				return { plan: await billing.activePlan(input.owner) };
			case 'set-plan':
				await billing.setPlan({ ownerId: input.owner, plan: input.plan, ...(input.billFrom ? { billFrom: billingTime(input.billFrom) } : {}) });
				return { plan: await billing.activePlan(input.owner) };
			case 'plan-checkout':
				if (simulate) throw new Error('Plan checkout is not configured.');
				return { url: await billing.planCheckoutUrl({ ownerId: input.owner, plan: input.plan, name: input.name,
					email: input.email, returnUrl: billingReturnUrl(input.returnUrl) }) };
			case 'pack-buy':
				return billing.credits.buy({ ownerId: input.owner, bucket: input.bucket, pack: input.pack, wallet: input.wallet, key: input.key });
			case 'pack-checkout':
				if (simulate) throw new Error('Credit pack checkout is not configured.');
				return { url: await billing.packCheckoutUrl({ ownerId: input.owner, name: input.name, email: input.email,
					returnUrl: billingReturnUrl(input.returnUrl), bucket: input.bucket, pack: input.pack,
					...(input.wallet ? { wallet: input.wallet } : {}) }) };
			case 'credit-purchases':
				return (await billing.invoices(input.owner)).filter(charge => charge.kind === 'credits').map(({
					state, amount, currency, bucket, wallet, credits, payUrl,
				}) => ({ state, amount, currency, bucket, wallet, credits, ...(payUrl && (state === 'pending' || state === 'failed') ? { payUrl } : {}) }));
			case 'card-setup':
				if (simulate) throw new Error('Hosted billing provider is not configured.');
				return { url: await billing.cardSetupUrl({ ownerId: input.owner, name: input.name, email: input.email, returnUrl: billingReturnUrl(input.returnUrl) }) };
			case 'portal':
				if (simulate) throw new Error('Hosted billing provider is not configured.');
				return { url: await billing.portalUrl({ ownerId: input.owner, returnUrl: billingReturnUrl(input.returnUrl) }) };
			case 'configure':
				if (input.savedCard === true) {
					await billing.cardSetupUrl({ ownerId: input.owner, name: input.owner, email: 'notes@example.test', returnUrl: 'https://notes.example.test/' });
					await billing.applyEvent({
						type: 'card.saved', eventId: 'notes-card:' + input.owner, customerId: 'notes:' + input.owner,
						card: { brand: 'visa', last4: '4242', fingerprint: 'notes:' + input.owner, country: null, expMonth: 12, expYear: 2050 },
					});
				} else if (input.savedCard === false) {
					await billing.applyEvent({ type: 'card.removed', eventId: 'notes-remove:' + input.owner, customerId: 'notes:' + input.owner });
				}
				if (input.complimentary !== undefined) {
					await billing.setComplimentary({ ownerId: input.owner, complimentary: input.complimentary });
				}
				break;
			case 'close':
				return { ...await billing.invoicePeriod({ start: billingTime(input.start), end: billingTime(input.end) }), calls };
			case 'history': {
				const history = await billing.invoices(input.owner);
				return history.filter(item => item.kind === 'invoice').map(({
					id, periodStart, state, amount, currency, lines, payUrl, complimentary, paidAt, createdAt,
				}) => ({ id, periodStart, state, amount, currency, lines, payUrl, complimentary, paidAt, createdAt }));
			}
			case 'event': {
				const { providerId, status } = input.payment;
				const event = { eventId: 'notes-result:' + providerId + ':' + status, providerId, customerId: 'notes:' + input.owner };
				if (status === 'paid') await billing.applyEvent({ ...event, type: 'charge.paid', amount: 0 });
				else if (status === 'failed') await billing.applyEvent({ ...event, type: 'charge.failed', reason: 'simulated declined payment' });
				else throw new Error('billing requires a final verified payment outcome');
				break;
			}
			case 'account': {
				const { ownerId, status, card, monthToDate, spendLimit, graceEndsAt, complimentary } = await billing.summary(input.owner);
				return {
					standing: { ownerId, status, card, monthToDate, spendLimit, graceEndsAt, complimentary },
					hasBilling: await billing.hasBilling(input.owner),
				};
			}
			case 'spend':
				return billing.checkSpend(input.owner, input.monthly);
			case 'limit':
				await billing.setSpendLimit({ ownerId: input.owner, limit: input.limit });
				break;
			case 'replay-webhook':
				registerNotesPlanStarted(billing);
				await billing.replayWebhook(input.eventId);
				break;
			case 'adjust': {
				const { adjustment, owner, providerId } = input;
				const event = { eventId: 'notes-adjustment:' + providerId + ':' + adjustment, providerId, customerId: 'notes:' + owner };
				if (adjustment === 'refunded') await billing.applyEvent({ ...event, type: 'charge.refunded', amount: 0 });
				else if (adjustment === 'disputed') await billing.applyEvent({ ...event, type: 'charge.disputed', amount: 0 });
				else if (adjustment === 'fraud_warning') await billing.applyEvent({ ...event, type: 'charge.fraud_warning' });
				else throw new Error('unknown verified invoice adjustment');
				break;
			}
			default: throw new Error('unknown Notes invoice action');
		}
		return { ok: true };
	},
});
