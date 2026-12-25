import type { App } from '@db3.ai/app';
import type { FastifyInstance } from 'fastify';
import { queueRecoveryRequest, recoveryAddress } from '../auth/recoveryDelivery';
import { HttpError } from './errors';

/** Mounts redemption and the configured recovery request at the same-origin boundary. */
export function registerPasswordRecovery(server: FastifyInstance, application: App, localDelivery: boolean, provider?: string): void {
	if (localDelivery) server.post('/api/password/forgot', { bodyLimit: 32 * 1024 }, async (request, reply) => {
		const body = request.body;
		const email = body && typeof body === 'object' && Object.keys(body).length === 1 && 'email' in body
			? recoveryAddress(body.email)
			: undefined;
		if (!email) throw new HttpError(400, 'Check the supplied fields and their length limits.');
		await queueRecoveryRequest(application, email, provider);
		return reply.code(202).send({ ok: true });
	});
	server.post('/api/password/reset', { bodyLimit: 32 * 1024 }, async request => {
		const input = readResetInput(request.body);
		if (!await application.auth.resetPassword(input)) {
			throw new HttpError(400, 'The password reset link is invalid or expired.');
		}
		return { ok: true };
	});
}

/** Bounds the public payload in the same units as the other Notes editions. */
function readResetInput(body: unknown): { token: string; email?: string; password: string } {
	if (body === null || typeof body !== 'object' || Array.isArray(body) ||
		Object.keys(body).some(key => key !== 'token' && key !== 'email' && key !== 'password')) {
		throw new HttpError(400, 'Check the supplied fields and their length limits.');
	}
	const { token, email, password } = body as Record<string, unknown>;
	if (typeof token !== 'string' || token.length < 1 || Buffer.byteLength(token) > 256 ||
		typeof password !== 'string' || password.length < 12 || password.length > 128 ||
		(email != null && (typeof email !== 'string' || email.length > 255))) {
		throw new HttpError(400, 'Check the supplied fields and their length limits.');
	}
	return { token, email: typeof email === 'string' ? email.trim().toLowerCase() : undefined, password };
}
