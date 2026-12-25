import { createHash, ECDH } from 'node:crypto';
import { app } from '../server/appContext';
import { PushSubscriptionRecord } from './PushSubscriptionRecord';
import { encryptPushPayload, vapidAuthorization, vapidKeysFromSeed, type VapidKeys } from './webPushCrypto';
import { InvalidPushSubscription } from './InvalidPushSubscription';
import type * as push from './contracts';

/** Push services of the major browsers; a subscription must name one of these hosts. */
export const DEFAULT_PUSH_HOSTS: readonly string[] = ['fcm.googleapis.com', '*.push.services.mozilla.com', '*.push.apple.com', '*.notify.windows.com'];

/**
 * Web push to a user's browsers and phones, even with every tab closed. Messages are
 * end-to-end encrypted to each device (RFC 8291) and signed with a VAPID key derived
 * from the app key (RFC 8292), so there is nothing else to configure.
 */
export class Push {
	#keys: VapidKeys | undefined;

	/** Creates the service; ordinary applications use app().push. */
	constructor(readonly options: push.PushOptions = {}) {}

	/** The VAPID public key, base64url, that the browser's `pushManager.subscribe()` needs. */
	get publicKey(): string { return this.#vapid().publicKey.toString('base64url'); }

	/**
	 * Saves a browser's subscription for a user, replacing any earlier owner of the
	 * same endpoint. Refuses endpoints outside the allowed push service hosts.
	 */
	async subscribe(userId: string, subscription: push.PushSubscriptionInput, label?: string | null): Promise<push.PushDevice> {
		const input = this.#validate(subscription);
		const endpointHash = hash(input.endpoint);
		const existing = await PushSubscriptionRecord.where('endpointHash', endpointHash).first();
		const fields = { userId, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, label: label?.trim().slice(0, 120) || null };
		if (existing) await PushSubscriptionRecord.where('id', existing.id).patch(fields);
		else await PushSubscriptionRecord.create({ ...fields, endpointHash }).save();
		return device(await PushSubscriptionRecord.where('endpointHash', endpointHash).firstOrFail());
	}

	/** Forgets one of the user's devices by its endpoint. */
	async unsubscribe(userId: string, endpoint: string): Promise<boolean> {
		return await PushSubscriptionRecord.where({ userId, endpointHash: hash(endpoint) }).delete() > 0;
	}

	/** Whether the user has saved at least one device. */
	async hasDevices(userId: string): Promise<boolean> {
		return Boolean(await PushSubscriptionRecord.where('userId', userId).first());
	}

	/** The user's devices, newest first. */
	async devices(userId: string): Promise<push.PushDevice[]> {
		return (await PushSubscriptionRecord.where('userId', userId).orderBy('createdAt', 'desc').limit(50).all()).map(device);
	}

	/**
	 * Sends one message to every device of the user. Devices whose push service says
	 * the subscription is gone (404/410) are removed. Other failures are logged.
	 * @returns How many devices accepted the message.
	 */
	async send(userId: string, message: push.PushMessage, options: push.PushSendOptions = {}): Promise<number> {
		const devices = await PushSubscriptionRecord.where('userId', userId).limit(50).all();
		const payload = Buffer.from(JSON.stringify({ title: message.title.slice(0, 200), body: message.body.slice(0, 1000), href: message.href ?? '/', ...message.tag ? { tag: message.tag } : {} }));
		const results = await Promise.all(devices.map(row => this.#deliver(row, payload, message.tag, options)));
		return results.filter(Boolean).length;
	}

	/** Posts one encrypted message; never throws for a single device. */
	async #deliver(row: PushSubscriptionRecord, payload: Buffer, tag: string | undefined, options: push.PushSendOptions): Promise<boolean> {
		try {
			const endpoint = new URL(row.endpoint);
			if (!this.#allowedHost(endpoint.hostname)) throw new Error('Push endpoint host is not allowed.');
			const body = encryptPushPayload(payload, Buffer.from(row.p256dh, 'base64url'), Buffer.from(row.auth, 'base64url'));
			const response = await fetch(endpoint, {
				method: 'POST',
				redirect: 'error',
				signal: AbortSignal.timeout(10_000),
				headers: {
					Authorization: vapidAuthorization(this.#vapid(), endpoint.origin, this.#subject()),
					'Content-Encoding': 'aes128gcm',
					'Content-Type': 'application/octet-stream',
					TTL: String(Math.max(0, Math.min(2_419_200, Math.trunc(options.ttlSeconds ?? 86_400)))),
					Urgency: options.urgency ?? 'normal',
					...tag ? { Topic: topic(tag) } : {},
				},
				body: new Uint8Array(body),
			});
			if (response.status === 404 || response.status === 410) { await PushSubscriptionRecord.where('id', row.id).delete(); return false; }
			if (!response.ok) throw new Error(`Push service answered ${response.status}.`);
			await PushSubscriptionRecord.where('id', row.id).patch({ lastUsedAt: new Date() });
			return true;
		} catch (error) {
			app().log.warn({ action: 'push:delivery-failed', device: row.id, err: error }, 'Push delivery failed');
			return false;
		}
	}

	/** Checks the browser's subscription before it is saved. */
	#validate(input: push.PushSubscriptionInput): push.PushSubscriptionInput {
		const fail = (): never => { throw new InvalidPushSubscription(); };
		if (!input || typeof input.endpoint !== 'string' || input.endpoint.length > 2048 || typeof input.keys?.p256dh !== 'string' || typeof input.keys.auth !== 'string') fail();
		let url: URL;
		try { url = new URL(input.endpoint); } catch { return fail(); }
		if (url.protocol !== 'https:' || url.username || url.password || url.port || !this.#allowedHost(url.hostname)) fail();
		const point = Buffer.from(input.keys.p256dh, 'base64url');
		if (point.length !== 65 || point[0] !== 4 || Buffer.from(input.keys.auth, 'base64url').length !== 16) fail();
		try { ECDH.convertKey(point, 'prime256v1'); } catch { fail(); }
		return { endpoint: url.href, keys: { p256dh: input.keys.p256dh, auth: input.keys.auth } };
	}

	/** Exact host or `*.` suffix match against the allowed push services. */
	#allowedHost(host: string): boolean {
		return (this.options.hosts ?? DEFAULT_PUSH_HOSTS).some(pattern => pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern);
	}

	/** The VAPID contact; push services refuse messages without one. */
	#subject(): string {
		if (this.options.subject) return this.options.subject;
		return new URL(app().url.to('/')).origin;
	}

	/** Keys derived once from the app key. */
	#vapid(): VapidKeys { return this.#keys ??= vapidKeysFromSeed(app().security.derive('push.vapid')); }
}

/** SHA-256 of an endpoint, for the unique index. */
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }

/** Topic header: at most 32 URL-safe characters. */
function topic(tag: string): string { return createHash('sha256').update(tag).digest('base64url').slice(0, 32); }

/** The public view of a saved device. */
function device(row: PushSubscriptionRecord): push.PushDevice {
	return { id: row.id, label: row.label, createdAt: new Date(row.createdAt).toISOString(), lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null };
}
