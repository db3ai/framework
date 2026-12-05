import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** Order of the P-256 group; a private scalar must be below it. */
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/** The VAPID signing key and its public key in the form browsers ask for. */
export interface VapidKeys { privateKey: KeyObject; publicKey: Buffer }

/**
 * Turns 32 secret bytes into a stable P-256 key pair, so the app key alone fixes the
 * VAPID identity and no extra secret is needed. Rehashes in the rare out-of-range case.
 */
export function vapidKeysFromSeed(seed: Buffer): VapidKeys {
	let scalar = seed;
	for (let round = 0; BigInt(`0x${scalar.toString('hex')}`) === 0n || BigInt(`0x${scalar.toString('hex')}`) >= P256_ORDER; round += 1) {
		scalar = Buffer.from(hkdfSync('sha256', seed, Buffer.alloc(0), `db3 vapid retry ${round}`, 32));
	}
	const ecdh = createECDH('prime256v1');
	ecdh.setPrivateKey(scalar);
	const publicKey = ecdh.getPublicKey();
	const privateKey = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: scalar.toString('base64url'), x: publicKey.subarray(1, 33).toString('base64url'), y: publicKey.subarray(33, 65).toString('base64url') } });
	return { privateKey, publicKey };
}

/** RFC 8292 `Authorization` header for one push service origin, valid for 12 hours. */
export function vapidAuthorization(keys: VapidKeys, audience: string, subject: string, now = Date.now()): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
	const signature = sign('sha256', Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' });
	return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${keys.publicKey.toString('base64url')}`;
}

/**
 * RFC 8291 `aes128gcm` body for one subscription: a fresh sender key per message,
 * one record, no padding.
 */
export function encryptPushPayload(payload: Buffer, receiverPublicKey: Buffer, authSecret: Buffer): Buffer {
	if (receiverPublicKey.length !== 65 || receiverPublicKey[0] !== 4) throw new Error('Push subscription key is not an uncompressed P-256 point.');
	if (authSecret.length !== 16) throw new Error('Push subscription auth secret must be 16 bytes.');
	if (payload.length > 3993) throw new Error('Push payload is too large.');
	const sender = createECDH('prime256v1');
	const senderPublicKey = sender.generateKeys();
	const shared = sender.computeSecret(receiverPublicKey);
	const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublicKey, senderPublicKey]);
	const inputKey = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
	const salt = randomBytes(16);
	const contentKey = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
	const nonce = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
	const cipher = createCipheriv('aes-128-gcm', contentKey, nonce);
	const encrypted = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(4096, 16);
	header.writeUInt8(senderPublicKey.length, 20);
	return Buffer.concat([header, senderPublicKey, encrypted]);
}
