import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHash, createPublicKey, hkdfSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const fixture = JSON.parse(readFileSync(new URL('fixtures/web-push-v1.json', import.meta.url), 'utf8'));

/** Reads binary fields from the synthetic browser fixture. */
export function pushBytes(name) {
	return Buffer.from(fixture[name], 'base64url');
}

/** Decrypts a real RFC 8291 delivery with the receiving browser's private key. */
export function readPushRecord(body) {
	assert.ok(body.length >= 103 && body.length <= 4096);
	assert.equal(body.readUInt32BE(16), 4096);
	assert.equal(body[20], 65);
	const receiver = createECDH('prime256v1');
	receiver.setPrivateKey(pushBytes('receiverPrivate'));
	const salt = body.subarray(0, 16);
	const sender = body.subarray(21, 86);
	const shared = receiver.computeSecret(sender);
	const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver.getPublicKey(), sender]);
	const inputKey = Buffer.from(hkdfSync('sha256', shared, pushBytes('auth'), info, 32));
	const key = Buffer.from(hkdfSync('sha256', inputKey, salt, 'Content-Encoding: aes128gcm\0', 16));
	const nonce = Buffer.from(hkdfSync('sha256', inputKey, salt, 'Content-Encoding: nonce\0', 12));
	const decipher = createDecipheriv('aes-128-gcm', key, nonce);
	decipher.setAuthTag(body.subarray(-16));
	const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
	assert.equal(plain.at(-1), 2);
	return JSON.parse(plain.subarray(0, -1).toString('utf8'));
}

/** Verifies that the request is signed by the stable browser key for its actual provider origin. */
export function verifyPushVapid(value, now) {
	const match = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(value);
	assert.ok(match, 'expected VAPID authorization');
	const [, token, publicKey] = match;
	assert.equal(publicKey, fixture.publicKey);
	const [header, claims, signature] = token.split('.');
	assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' });
	const { aud, exp, sub } = JSON.parse(Buffer.from(claims, 'base64url').toString());
	assert.equal(aud, 'https://' + fixture.providerHost);
	assert.equal(sub, fixture.subject);
	assert.ok(Number.isInteger(exp) && Math.abs(exp - now - 43200) <= 10);
	const point = pushBytes('publicKey');
	const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
		x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
	assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
}

/** Checks delivery metadata independently from either native sender. */
export function verifyPushDelivery(headers, body, { message = fixture.message, ttl = fixture.ttl, urgency = fixture.urgency } = {}) {
	verifyPushVapid(headers.authorization, Math.floor(Date.now() / 1000));
	assert.equal(headers['content-encoding'], 'aes128gcm');
	assert.equal(headers['content-type'], 'application/octet-stream');
	assert.equal(headers.ttl, String(ttl));
	assert.equal(headers.urgency, urgency);
	assert.equal(headers.topic, createHash('sha256').update(message.tag).digest('base64url').slice(0, 32));
	assert.deepEqual(readPushRecord(body), message);
}
