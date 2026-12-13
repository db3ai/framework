import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

/** iCloud Keychain's AAGUID, so new test passkeys get a realistic default name. */
const ICLOUD_AAGUID = 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd';

/**
 * A software passkey for tests: it answers the same prompts a phone or password manager would,
 * with a real P-256 key, so passkey routes can be tested end to end without a browser.
 *
 * @example
 * const device = new TestPasskey('https://example.test');
 * const added = await app.auth.passkeys.registrationOptions(user);
 * await app.auth.passkeys.register(user, { state: added.state, response: device.create(added.options) });
 * const prompt = await app.auth.passkeys.signInOptions();
 * const session = await app.auth.issueTokenForPasskey({ state: prompt.state, response: device.get(prompt.options) });
 */
export class TestPasskey {
	readonly credentialId = isoBase64URL.fromBuffer(new Uint8Array(randomBytes(16)));
	private readonly privateKey: KeyObject;
	private readonly publicKey: KeyObject;
	private counter = 0;
	private userHandle = '';

	/**
	 * @param origin - The page the browser would be on, such as `https://db3.ai`.
	 * @param options - `synced: false` acts like a security key, counting each use.
	 */
	constructor(readonly origin: string, private readonly options: { synced?: boolean; aaguid?: string } = {}) {
		({ privateKey: this.privateKey, publicKey: this.publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }));
	}

	/** Answers a "create a passkey" prompt, like `navigator.credentials.create`. */
	create(options: PublicKeyCredentialCreationOptionsJSON): RegistrationResponseJSON {
		this.userHandle = options.user.id;
		const jwk = this.publicKey.export({ format: 'jwk' });
		const coseKey = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, isoBase64URL.toBuffer(String(jwk.x))], [-3, isoBase64URL.toBuffer(String(jwk.y))]]);
		const id = isoBase64URL.toBuffer(this.credentialId);
		const aaguid = Buffer.from((this.options.aaguid ?? ICLOUD_AAGUID).replace(/-/g, ''), 'hex');
		const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
		const authData = Buffer.concat([this.authData(options.rp.id ?? new URL(this.origin).hostname, 0x40), aaguid, length, id, Buffer.from(isoCBOR.encode(coseKey))]);
		const attestationObject = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]) as never);
		return {
			id: this.credentialId, rawId: this.credentialId, type: 'public-key', clientExtensionResults: {},
			response: { clientDataJSON: this.clientData('webauthn.create', options.challenge), attestationObject: isoBase64URL.fromBuffer(attestationObject), transports: ['internal', 'hybrid'] },
		};
	}

	/** Answers a "sign in with a passkey" prompt, like `navigator.credentials.get`. */
	get(options: PublicKeyCredentialRequestOptionsJSON): AuthenticationResponseJSON {
		if (this.options.synced === false) this.counter++;
		const authenticatorData = this.authData(options.rpId ?? new URL(this.origin).hostname, 0);
		const clientDataJSON = this.clientData('webauthn.get', options.challenge);
		const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(isoBase64URL.toBuffer(clientDataJSON)).digest()]), this.privateKey);
		return {
			id: this.credentialId, rawId: this.credentialId, type: 'public-key', clientExtensionResults: {},
			response: { clientDataJSON, authenticatorData: isoBase64URL.fromBuffer(new Uint8Array(authenticatorData)), signature: isoBase64URL.fromBuffer(new Uint8Array(signature)), userHandle: this.userHandle || undefined },
		};
	}

	/** rpIdHash, flags (user present + verified, backed up when synced) and the use counter. */
	private authData(rpId: string, extraFlags: number): Buffer {
		const synced = this.options.synced !== false;
		const flags = 0x01 | 0x04 | (synced ? 0x08 | 0x10 : 0) | extraFlags;
		const count = Buffer.alloc(4); count.writeUInt32BE(synced ? 0 : this.counter);
		return Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), count]);
	}

	private clientData(type: string, challenge: string): string {
		return isoBase64URL.fromUTF8String(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
	}
}
