import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify, createPublicKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import { InAppRecord } from '@db3.ai/app/in-app';
import { NotificationFollowUpJob, NotificationDeliveryRecord } from '@db3.ai/app/notifications';
import { PushSubscriptionRecord } from '@db3.ai/app/push';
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
	await application.db.install(UserIdentity, PushSubscriptionRecord, InAppRecord, NotificationDeliveryRecord);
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
		await application.push.subscribe('user-1', keys.subscription);
		await application.push.subscribe('user-2', keys.subscription);
		expect(await application.push.devices('user-1')).toEqual([]);
		fetch.mockResolvedValueOnce(new Response(null, { status: 410 }));
		expect(await application.push.send('user-2', { title: 'Hi', body: 'There' })).toBe(0);
		expect(await PushSubscriptionRecord.query().count()).toBe(0);
		await application.push.subscribe('user-2', keys.subscription);
		expect(await application.push.unsubscribe('user-2', keys.subscription.endpoint)).toBe(true);
	});

	it('sends a held follow-up only while its in-app item is unread', async () => {
		const user = UserIdentity.create({ name: 'Ann', email: 'ann@example.test' });
		await user.save();
		const keys = browserKeys();
		await application.push.subscribe(String(user.id), keys.subscription);
		const [item] = await application.inApp.send(String(user.id), { title: 'Done', body: 'Finished.' }, { scope: { type: 'account' }, type: 'chat', subject: 'chat:1' });
		fetch.mockResolvedValue(new Response(null, { status: 201 }));
		const followUp = { userId: String(user.id), inAppId: item!.id, channel: 'push', message: { message: { title: 'Done', body: 'Finished.' }, options: {} } };
		await new NotificationFollowUpJob(followUp).handle();
		expect(fetch).toHaveBeenCalledTimes(1);
		// A repeated follow-up (a retried send queues it again) finds the push claimed.
		await new NotificationFollowUpJob(followUp).handle();
		expect(fetch).toHaveBeenCalledTimes(1);

		// A failed send gives its claim back, so the job's retry sends, once.
		const [second] = await application.inApp.send(String(user.id), { title: 'Again', body: 'Finished again.' }, { scope: { type: 'account' }, type: 'chat', subject: 'chat:1' });
		const mail = vi.spyOn(application.mail, 'send').mockRejectedValueOnce(new Error('mail provider down')).mockResolvedValue(undefined as never);
		const retried = { userId: String(user.id), inAppId: second!.id, channel: 'mail', message: { to: 'ann@example.test', subject: 'Done', text: 'Finished again.' } };
		await expect(new NotificationFollowUpJob(retried).handle()).rejects.toThrow('mail provider down');
		await new NotificationFollowUpJob(retried).handle();
		await new NotificationFollowUpJob(retried).handle();
		expect(mail).toHaveBeenCalledTimes(2);
		mail.mockRestore();

		// Once read, a held follow-up sends nothing.
		const [third] = await application.inApp.send(String(user.id), { title: 'Third', body: 'Finished a third time.' }, { scope: { type: 'account' }, type: 'chat', subject: 'chat:1' });
		await application.auth.runWithUser(user, () => application.inApp.readSubject('chat:1', { type: 'account' }));
		await new NotificationFollowUpJob({ ...followUp, inAppId: third!.id }).handle();
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
