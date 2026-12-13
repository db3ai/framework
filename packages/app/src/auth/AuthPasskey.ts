import { ActiveRecord, type FieldBuilder } from '../db';

/**
 * One passkey an account signs in with (WebAuthn). Only the public key is kept: the private
 * key never leaves the person's device or password manager (iCloud Keychain, Google Password
 * Manager, 1Password and others), which also copies it to their other devices.
 */
export class AuthPasskey extends ActiveRecord {
	static override table = 'auth_passkeys';
	static override primaryKey = 'id';

	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			userId: field.string({ column: 'user_id', required: true, maxLength: 255, length: 255, index: true }),
			credentialId: field.string({ column: 'credential_id', required: true, unique: true, maxLength: 512, length: 512, comment: 'WebAuthn credential id, base64url.' }),
			publicKey: field.text({ column: 'public_key', required: true, comment: 'COSE public key, base64url.' }),
			counter: field.integer({ unsigned: true, big: true, comment: 'Signature counter the authenticator reported last; synced passkeys keep 0.' }),
			transports: field.json<string[]>({ comment: 'How the browser reaches the authenticator (internal, hybrid, usb...).' }),
			name: field.string({ required: true, maxLength: 120, length: 120 }),
			synced: field.boolean({ comment: 'Backed up by its password manager, so it is on the person\'s other devices too.' }),
			lastChallengeAt: field.integer({ column: 'last_challenge_at', unsigned: true, big: true, comment: 'Issue time (ms) of the last sign-in challenge it answered; older ones are refused.' }),
			lastUsedAt: field.timestamp({ column: 'last_used_at' }),
			removedAt: field.timestamp({ column: 'removed_at', comment: 'Removed by the person; kept so an old prompt can\'t add it back.' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		};
	}

	declare id: string | null;
	declare userId: string | null;
	declare credentialId: string | null;
	declare publicKey: string | null;
	declare counter: number | null;
	declare transports: string[] | null;
	declare name: string | null;
	declare synced: boolean | null;
	declare lastChallengeAt: number | null;
	declare lastUsedAt: Date | null;
	declare removedAt: Date | null;
	declare createdAt: Date | null;
}
