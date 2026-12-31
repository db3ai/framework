import type { FastifyInstance } from 'fastify';
import type { App } from '@db3.ai/app';
import { BillingWebhookPayloadError, BillingWebhookPendingError, BillingWebhookProviderError, BillingWebhookSignatureError, stripeWebhookVerifier, type StripeWebhookOptions } from '@db3.ai/app/billing';
import { registerNotesPlanStarted } from './notesPlanStarted';

export const invoiceWebhookPath = '/api/notes/billing/webhook';

/** Mounts only the payment callback with a bounded raw request parser and signed delivery authentication. */
export async function registerInvoiceWebhook(server: FastifyInstance, application: App, options: StripeWebhookOptions) {
	const verify = stripeWebhookVerifier(options);
	const removePlanListener = registerNotesPlanStarted(application.billing);
	if (removePlanListener) server.addHook('onClose', async () => removePlanListener());
	await server.register(async scope => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
		scope.post(invoiceWebhookPath, { bodyLimit: 1 << 20 }, async (request, reply) => {
			const signature = request.headers['stripe-signature'];
			if (typeof signature !== 'string' || !Buffer.isBuffer(request.body)) {
				return reply.code(400).send({ message: 'Invalid billing webhook.' });
			}
			try {
				await application.billing.handleWebhook(request.body, signature, verify);
				return { received: true };
			} catch (error) {
				if (error instanceof BillingWebhookSignatureError || error instanceof BillingWebhookPayloadError) {
					return reply.code(400).send({ message: 'Invalid billing webhook.' });
				}
				if (error instanceof BillingWebhookPendingError) {
					return reply.code(503).send({ message: 'Billing webhook is awaiting its invoice.' });
				}
				if (error instanceof BillingWebhookProviderError) {
					return reply.code(503).send({ message: 'Billing provider lookup is unavailable.' });
				}
				request.log.error('Notes billing webhook application failed');
				return reply.code(500).send({ message: 'Billing webhook could not be applied.' });
			}
		});
	});
}
