import type { FastifyInstance } from 'fastify';
import type { App } from '@db3.ai/app';
import { InvalidPushSubscription, type PushSubscriptionInput } from '@db3.ai/app/push';
import { requireUser } from './session';

export const pushDevicePath = '/api/push/devices';
const endpoint = { type: 'string', minLength: 1, maxLength: 2048 };
const deviceLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

/** Binds device management to the current account and the app's normal write-origin policy. */
export function registerWebPushDevices(server: FastifyInstance, application: App): void {
	server.get(pushDevicePath, async request => {
		const user = await requireUser(application, request);
		return { publicKey: application.push.publicKey, devices: await application.push.devices(String(user.id)) };
	});
	server.post<{ Body: { subscription: PushSubscriptionInput; label?: string } }>(pushDevicePath, {
		config: deviceLimit,
		schema: { body: { type: 'object', additionalProperties: false, required: ['subscription'], properties: {
			label: { type: 'string', maxLength: 120 },
			subscription: { type: 'object', additionalProperties: false, required: ['endpoint', 'keys'], properties: {
				endpoint, expirationTime: { type: ['number', 'null'] },
				keys: { type: 'object', additionalProperties: false, required: ['p256dh', 'auth'], properties: {
					p256dh: { type: 'string', maxLength: 128 }, auth: { type: 'string', maxLength: 64 },
				} },
			} },
		} } },
	}, async (request, reply) => {
		const user = await requireUser(application, request);
		try {
			const device = await application.push.subscribe(String(user.id), request.body.subscription, request.body.label);
			return reply.code(201).send({ device });
		} catch (error) {
			if (error instanceof InvalidPushSubscription) return reply.code(400).send({ message: error.message });
			throw error;
		}
	});
	server.delete<{ Body: { endpoint: string } }>(pushDevicePath, {
		config: deviceLimit,
		schema: { body: { type: 'object', additionalProperties: false, required: ['endpoint'], properties: { endpoint } } },
	}, async request => {
		const user = await requireUser(application, request);
		return { removed: await application.push.unsubscribe(String(user.id), request.body.endpoint) };
	});
}
