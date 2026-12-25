import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify, createPublicKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import { InAppRecord } from '@db3.ai/app/in-app';
import { QueuedJob } from '@db3.ai/app/queue';
import { NotificationFollowUpJob, NotificationRecord, NotificationPreference, PushMessage } from '@db3.ai/app/notifications';
import { InvalidPushSubscription, PushSubscriptionRecord } from '@db3.ai/app/push';
import { Security } from '@db3.ai/app/security';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { vapidKeysFromSeed } from '../webPushCrypto';

let database: GeneratedTestDatabase;
let application: App;
const fetch = vi.fn<typeof globalThis.fetch>();

/** A browser's push keys, kept so the test can decrypt what the server sends. */
function browserKeys() {
	const ecdh = createECDH('prime256v1');
	const publicKey = ecdh.generateKeys();
	const auth = randomBytes(16);
	return { ecdh, auth, subscription: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`, keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') } } };
}

/** RFC 8291 receiver side: proves the body decrypts with only the browser's keys. */
function decrypt(body: Buffer, keys: ReturnType<typeof browserKeys>): string {
	const salt = body.subarray(0, 16);
	const idLength = body.readUInt8(20);
	const senderPublicKey = body.subarray(21, 21 + idLength);
	const shared = keys.ecdh.computeSecret(senderPublicKey);
	const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), keys.ecdh.getPublicKey(), senderPublicKey]);
	const inputKey = Buffer.from(hkdfSync('sha256', shared, keys.auth, keyInfo, 32));
	const contentKey = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
	const nonce = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
	const record = body.subarray(21 + idLength);
	const decipher = createDecipheriv('aes-128-gcm', contentKey, nonce, { authTagLength: 16 });
	decipher.setAuthTag(record.subarray(record.length - 16));
	const plain = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
	expect(plain.at(-1)).toBe(2);
	return plain.subarray(0, -1).toString();
}

beforeEach(async () => {
	vi.stubGlobal('fetch', fetch);
	fetch.mockReset();
	database = await createGeneratedTestDatabase('push');
	application = new App({ db: database.db, url: { baseUrl: 'https://app.example.test' }, config: { security: { key: Security.generateKey() } } });
	await application.db.install(UserIdentity, PushSubscriptionRecord, InAppRecord, NotificationRecord, NotificationPreference, QueuedJob);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	try { if (application) await application.close(); } finally { if (database) await database.destroy(); }
});

describe('web push', () => {
	it('derives a stable VAPID key from the app key and signs for the push service origin', async () => {
		const seed = application.security.derive('push.vapid');
		expect(vapidKeysFromSeed(seed).publicKey.equals(vapidKeysFromSeed(seed).publicKey)).toBe(true);
		expect(application.push.publicKey).toBe(vapidKeysFromSeed(seed).publicKey.toString('base64url'));
		expect(application.security.derive('other')).not.toEqual(seed);
		const keys = browserKeys();
		await application.push.subscribe('user-1', keys.subscription, 'Chrome on macOS');
		fetch.mockResolvedValueOnce(new Response(null, { status: 201 }));

		expect(await application.push.send('user-1', { title: 'Done', body: 'Your chat finished.', href: '/chats/1', tag: 'chat:1' }, { urgency: 'high' })).toBe(1);

		const [url, init] = fetch.mock.calls[0]!;
		expect(String(url)).toBe(keys.subscription.endpoint);
		const headers = init!.headers as Record<string, string>;
		expect(headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', Urgency: 'high', TTL: '86400' });
		expect(headers.Topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
		const [, token, publicKey] = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization)!;
		expect(publicKey).toBe(application.push.publicKey);
		const [header, claims, signature] = token!.split('.');
		expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'https://app.example.test' });
		const verifier = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: Buffer.from(publicKey!, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(publicKey!, 'base64url').subarray(33).toString('base64url') } });
		expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: verifier, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
		expect(JSON.parse(decrypt(Buffer.from(init!.body as Uint8Array), keys))).toEqual({ title: 'Done', body: 'Your chat finished.', href: '/chats/1', tag: 'chat:1' });
		expect((await application.push.devices('user-1'))[0]).toMatchObject({ label: 'Chrome on macOS', lastUsedAt: expect.any(String) });
	});

	it('refuses endpoints outside the push services and forgets devices the service says are gone', async () => {
		const keys = browserKeys();
		await expect(application.push.subscribe('user-1', { ...keys.subscription, endpoint: 'https://internal.example.test/hook' })).rejects.toThrow('Invalid push subscription');
		await expect(application.push.subscribe('user-1', { ...keys.subscription, endpoint: 'http://fcm.googleapis.com/x' })).rejects.toThrow('Invalid push subscription');
		await expect(application.push.subscribe('user-1', { ...keys.subscription, keys: { ...keys.subscription.keys, auth: 'short' } })).rejects.toThrow('Invalid push subscription');
		const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString('base64url');
		await expect(application.push.subscribe('user-1', {
			...keys.subscription, keys: { ...keys.subscription.keys, p256dh: offCurve },
		})).rejects.toBeInstanceOf(InvalidPushSubscription);
		await application.push.subscribe('user-1', keys.subscription);
		await application.push.subscribe('user-2', keys.subscription);
		expect(await application.push.devices('user-1')).toEqual([]);
		fetch.mockResolvedValueOnce(new Response(null, { status: 410 }));
		expect(await application.push.send('user-2', { title: 'Hi', body: 'There' })).toBe(0);
		expect(await PushSubscriptionRecord.query().count()).toBe(0);
		await application.push.subscribe('user-2', keys.subscription);
		expect(await application.push.unsubscribe('user-2', keys.subscription.endpoint)).toBe(true);
	});

	it('sends a held push only while its in-app item is unread, once, and logs it', async () => {
		const user = UserIdentity.create({ name: 'Ann', email: 'ann@example.test' });
		await user.save();
		const keys = browserKeys();
		await application.push.subscribe(String(user.id), keys.subscription);
		fetch.mockResolvedValue(new Response(null, { status: 201 }));
		const notification = (key: string) => ({ type: 'chat.finished', key: () => key, subject: () => 'chat:1', via: () => ['inApp', 'push'] as const, toInApp: () => ({ title: 'Done', body: 'Finished.' }), toPush: () => new PushMessage({ title: 'Done', body: 'Finished.' }) });
		const held = async (key: string) => {
			await application.notifications.send(user, notification(key));
			const row = await NotificationRecord.where({ key, channel: 'push' }).first();
			return new NotificationFollowUpJob({ notificationId: row!.id, message: { channel: 'push', title: 'Done', body: 'Finished.' } });
		};
		const first = await held('one');
		await first.handle();
		await first.handle();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(await NotificationRecord.where({ key: 'one', channel: 'push' }).first()).toMatchObject({ channel: 'push', address: String(user.id), status: 'sent', sentAt: expect.any(Date) });

		// Once read, a held push sends nothing and is logged as skipped.
		const second = await held('two');
		await application.auth.runWithUser(user, () => application.inApp.readSubject('chat:1', { type: 'account' }));
		await second.handle();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(await NotificationRecord.where({ key: 'two', channel: 'push' }).first()).toMatchObject({ status: 'skipped' });
	});

	it('sends a composed one-off message like a model: routed, recorded, sent', async () => {
		const user = UserIdentity.create({ name: 'Ann', email: 'ann@example.test' });
		await user.save();
		const sms = { route: vi.fn(() => '+447700900123'), render: vi.fn(), send: vi.fn(async () => ({ id: 'sms-1' })) };
		application.notifications.extend('sms', sms);
		const message = { channel: 'sms', body: 'Your code is 123456' };

		const record = await NotificationRecord.compose({ user, type: 'account.security', message }).send();

		expect(sms.send).toHaveBeenCalledWith('+447700900123', message);
		expect(record).toMatchObject({ channel: 'sms', address: '+447700900123', status: 'sent', reference: 'sms-1', content: message });
		expect(await NotificationRecord.where({ userId: String(user.id), type: 'account.security' }).first()).toMatchObject({ status: 'sent', content: message });
		await expect(NotificationRecord.create({ userId: String(user.id), type: 'x' }).send()).rejects.toThrow('Only a composed notification');
	});
});
