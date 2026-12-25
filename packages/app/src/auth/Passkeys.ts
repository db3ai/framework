import type { Knex } from 'knex';
import type {
	AuthenticationResponseJSON,
	AuthenticatorTransport,
	PublicKeyCredentialCreationOptionsJSON,
	PublicKeyCredentialRequestOptionsJSON,
	RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { app } from '../server/appContext';
import { AuthPasskey } from './AuthPasskey';
import { passkeyProviderName } from './passkeyProviders';

export type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON };

/**
 * Where passkeys belong. Set once in app config under `auth.passkeys` (or `AuthOptions.passkeys`).
 * A passkey is bound to the site's domain, so it only works on `origin`'s host name and its
 * subdomains: changing the domain later means people add their passkeys again.
 */
export interface PasskeySettings {
	/** Name people see in their password manager, such as "db3 Cloud". */
	name: string;
	/** Exact browser origin, including any non-default port. */
	origin: string;
}

/** A passkey as account settings show it. Never includes the key itself. */
export interface PasskeySummary {
	id: string;
	name: string;
	/** True when its password manager syncs it to the person's other devices. */
	synced: boolean;
	createdAt: string | null;
	lastUsedAt: string | null;
}

/** What the browser needs to make or use a passkey, and the sealed state to send back with its answer. */
export interface PasskeyCeremony<TOptions> {
	/** Pass to `startRegistration` / `startAuthentication` from `@simplewebauthn/browser` (or `@db3.ai/account`). */
	options: TOptions;
	/** Sealed with the app key and good for five minutes; the browser returns it unchanged. */
	state: string;
}

/** Thrown when a passkey is refused: cancelled, unknown, expired, used twice, or for another site. */
export class PasskeyError extends Error {
	constructor(message = 'That passkey did not work. Try again.') {
		super(message);
		this.name = 'PasskeyError';
	}
}

/** Loads the verifier when an app starts a ceremony. */
async function webauthn() {
	try {
		return await import('@simplewebauthn/server');
	} catch (cause) {
		throw new Error('Passkeys require @simplewebauthn/server and Node.js 22 or later.', { cause });
	}
}

/** How long a passkey prompt stays good. */
const CEREMONY_MS = 5 * 60 * 1000;
const REGISTER_CONTEXT = { additionalAuthenticatedData: 'auth:passkey-register' };
const SIGN_IN_CONTEXT = { additionalAuthenticatedData: 'auth:passkey-sign-in' };

interface SealedCeremony {
	challenge: string;
	issuedAt: number;
	origin: string;
	userId?: string;
}

/** What {@link Passkeys} needs from Auth; Auth wires it, apps use `app.auth.passkeys`. */
export interface PasskeysContext {
	knex: () => Knex;
	model: typeof AuthPasskey;
	settings: () => PasskeySettings | undefined;
	/** Locks the saved account in the same order as a concurrent account merge. */
	lockAccount: (id: string, transaction: Knex.Transaction) => Promise<boolean>;
}

/**
 * Passkey sign-in (WebAuthn). People add passkeys in account settings; each one signs in on
 * its own, without a password or an authenticator code, because the device already checked
 * who is holding it (Face ID, Touch ID, Windows Hello or the device PIN). Every check runs on
 * the server; a prompt's state is sealed with the app key, so nothing is stored between the
 * two steps. Use it as `app.auth.passkeys`.
 */
export class Passkeys {
	/** Binds ceremonies to the application's settings, model and account store. */
	constructor(private readonly context: PasskeysContext) { }

	/** True when `auth.passkeys` is configured. */
	get enabled(): boolean {
		return Boolean(this.context.settings());
	}

	/**
	 * Starts adding a passkey to a signed-in account. Ask for a recent sign-in first: a
	 * passkey is a new way into the account.
	 *
	 * @param user - The signed-in account, `{ id, email, name }`.
	 * @example
	 * const { options, state } = await app.auth.passkeys.registrationOptions(user);
	 */
	async registrationOptions(user: { id: string | null; email?: string | null; name?: string | null }): Promise<PasskeyCeremony<PublicKeyCredentialCreationOptionsJSON>> {
		const settings = this.requireSettings();
		const userId = requireId(user.id);
		const existing = await this.context.model.query(this.context.knex()).where('userId', userId).whereNull('removedAt').all() as AuthPasskey[];
		const { generateRegistrationOptions } = await webauthn();
		const options = await generateRegistrationOptions({
			rpName: settings.name,
			rpID: rpId(settings),
			userID: new TextEncoder().encode(userId),
			userName: user.email || user.name || userId,
			userDisplayName: user.name || user.email || '',
			attestationType: 'none',
			// The same password manager can't add a second passkey for one account here.
			excludeCredentials: existing.map(row => ({ id: String(row.credentialId), transports: row.transports ?? undefined })),
			// Discoverable, so it signs in without typing an email; verified, so it counts as two factors.
			authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
		});
		return { options, state: seal({ challenge: options.challenge, issuedAt: Date.now(), origin: settings.origin, userId }, REGISTER_CONTEXT) };
	}

	/**
	 * Saves the passkey the browser made. `name` is optional: it defaults to the password
	 * manager's name when known ("iCloud Keychain", "Google Password Manager"), else "Passkey".
	 */
	async register(user: { id: string | null }, input: { state: string; response: RegistrationResponseJSON; name?: string | null }): Promise<PasskeySummary> {
		const settings = this.requireSettings();
		const userId = requireId(user.id);
		const sealed = open(input.state, settings.origin, REGISTER_CONTEXT);
		if (sealed.userId !== userId) throw new PasskeyError('This passkey prompt was for another account. Start again.');
		const { verifyRegistrationResponse } = await webauthn();
		const result = await verifyRegistrationResponse({
			response: input.response,
			expectedChallenge: sealed.challenge,
			expectedOrigin: settings.origin,
			expectedRPID: rpId(settings),
			requireUserVerification: true,
		}).catch(() => ({ verified: false as const }));
		if (!result.verified) throw new PasskeyError();
		const { credential, credentialBackedUp, aaguid } = result.registrationInfo;
		// The account lock prevents enrollment on a source identity that a concurrent merge has deleted.
		return this.context.knex().transaction(async transaction => {
			if (!await this.context.lockAccount(userId, transaction)) throw new PasskeyError();
			// Keep removed credentials reserved so an earlier result cannot restore them.
			const known = await this.context.model.query(transaction).where('credentialId', credential.id).first() as AuthPasskey | null;
			if (known) throw new PasskeyError(known.removedAt ? 'This passkey was removed. Make a new one to add it again.' : 'This passkey is already added.');
			const row = new this.context.model({
				userId,
				credentialId: credential.id,
				publicKey: Buffer.from(credential.publicKey).toString('base64url'),
				counter: credential.counter,
				transports: credential.transports ?? [],
				name: input.name?.trim().slice(0, 120) || passkeyProviderName(aaguid) || 'Passkey',
				synced: credentialBackedUp,
			}, { db: transaction });
			try {
				await row.save();
			} catch (error) {
				if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
					throw new PasskeyError('This passkey is already added.');
				}
				throw error;
			}
			return summary(row);
		});
	}

	/**
	 * Starts a passkey sign-in. No email is needed: the browser lists the passkeys it has for
	 * this site and the person picks one.
	 */
	async signInOptions(): Promise<PasskeyCeremony<PublicKeyCredentialRequestOptionsJSON>> {
		const settings = this.requireSettings();
		const { generateAuthenticationOptions } = await webauthn();
		const options = await generateAuthenticationOptions({ rpID: rpId(settings), userVerification: 'required' });
		return { options, state: seal({ challenge: options.challenge, issuedAt: Date.now(), origin: settings.origin }, SIGN_IN_CONTEXT) };
	}

	/**
	 * Checks a passkey sign-in and returns the account's id. Each prompt works once.
	 * Apps normally call `app.auth.issueTokenForPasskey`, which also starts the session.
	 */
	async verifySignIn(input: { state: string; response: AuthenticationResponseJSON }): Promise<string> {
		return this.completeSignIn(input, userId => Promise.resolve(userId));
	}

	/** Claims a verified assertion and commits the caller's account write on the same connection. */
	async completeSignIn<T>(
		input: { state: string; response: AuthenticationResponseJSON },
		complete: (userId: string, transaction: Knex.Transaction) => Promise<T>,
	): Promise<T> {
		const settings = this.requireSettings();
		const sealed = open(input.state, settings.origin, SIGN_IN_CONTEXT);
		const suppliedId = input.response?.id;
		if (typeof suppliedId !== 'string' || !/^[\w-]{1,512}$/.test(suppliedId)) throw new PasskeyError();
		const row = await this.context.model.query(this.context.knex()).where('credentialId', suppliedId).whereNull('removedAt').first() as AuthPasskey | null;
		if (!row?.userId || row.credentialId !== suppliedId || !row.publicKey) throw new PasskeyError('This passkey is not added to any account here. Sign in another way, then add it in your account settings.');
		const { userId, credentialId, publicKey } = row;
		// The account comes from the stored credential, not the passkey's user handle: after two
		// accounts merge, the handle still names the merged one. The signature check proves the key.
		const { verifyAuthenticationResponse } = await webauthn();
		const result = await verifyAuthenticationResponse({
			response: input.response,
			expectedChallenge: sealed.challenge,
			expectedOrigin: settings.origin,
			expectedRPID: rpId(settings),
			requireUserVerification: true,
			credential: { id: credentialId, publicKey: Buffer.from(publicKey, 'base64url'), counter: Number(row.counter ?? 0), transports: (row.transports ?? []) as AuthenticatorTransport[] },
		}).catch(() => ({ verified: false as const, authenticationInfo: undefined }));
		if (!result.verified || !result.authenticationInfo) throw new PasskeyError();
		const { newCounter, credentialBackedUp } = result.authenticationInfo;
		// Claim and session commit together. A merge or removal after verification must
		// refuse this attempt, and two copies of the same assertion must never both issue sessions.
		return this.context.knex().transaction(async transaction => {
			if (!await this.context.lockAccount(userId, transaction)) throw new PasskeyError();
			const updated = await transaction(this.context.model.table)
				.where({ id: row.id, user_id: userId })
				.whereNull('removed_at')
				.andWhere(query => query.whereNull('last_challenge_at').orWhere('last_challenge_at', '<', sealed.issuedAt))
				.andWhere(query => row.counter === null ? query.whereNull('counter') : query.where('counter', row.counter))
				.update({ last_challenge_at: sealed.issuedAt, counter: newCounter, synced: credentialBackedUp, last_used_at: new Date() });
			if (!updated) throw new PasskeyError('This passkey prompt was already used. Try again.');
			return complete(userId, transaction);
		});
	}

	/** The account's passkeys, newest first. */
	async list(user: { id: string | null }): Promise<PasskeySummary[]> {
		const rows = await this.context.model.query(this.context.knex()).where('userId', requireId(user.id)).whereNull('removedAt').orderBy('createdAt', 'desc').all() as AuthPasskey[];
		return rows.map(summary);
	}

	/** Renames one of the account's passkeys; false when it isn't theirs. */
	async rename(user: { id: string | null }, passkeyId: string, name: string): Promise<boolean> {
		const clean = name.trim().slice(0, 120);
		if (!clean) throw new PasskeyError('Give the passkey a name.');
		return Boolean(await this.context.knex()(this.context.model.table).where({ id: passkeyId, user_id: requireId(user.id) }).whereNull('removed_at').update({ name: clean }));
	}

	/**
	 * Removes one of the account's passkeys; false when it isn't theirs. The password manager
	 * still lists it until the person deletes it there, but it no longer signs in. The row stays,
	 * marked removed, so the prompt that made it can never add it back.
	 */
	async remove(user: { id: string | null }, passkeyId: string): Promise<boolean> {
		return Boolean(await this.context.knex()(this.context.model.table).where({ id: passkeyId, user_id: requireId(user.id) }).whereNull('removed_at').update({ removed_at: new Date() }));
	}

	/** Requires a configured relying party with an exact HTTPS or local development origin. */
	private requireSettings(): PasskeySettings {
		const settings = this.context.settings();
		if (!settings) throw new PasskeyError('Passkeys are not set up for this app.');
		const origin = URL.canParse(settings.origin) ? new URL(settings.origin) : null;
		if (!origin || origin.origin !== settings.origin || !settings.name.trim()
			|| (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
			throw new Error('Passkeys require a relying party name and an exact HTTPS or loopback HTTP origin.');
		}
		return settings;
	}
}

/** The domain passkeys are bound to: the origin's host name. */
function rpId(settings: PasskeySettings): string {
	return new URL(settings.origin).hostname;
}

/** Requires the stable identifier of a saved account. */
function requireId(id: string | null | undefined): string {
	if (!id) throw new Error('This needs a saved account.');
	return id;
}

/** Seals the challenge for a later request using the kept application key. */
function seal(value: SealedCeremony, context: { additionalAuthenticatedData: string }): string {
	return app().security.encryptJson(value, context);
}

/** Opens a prompt for the expected purpose and origin within the five-minute window. */
function open(state: string, origin: string, context: { additionalAuthenticatedData: string }): SealedCeremony {
	let sealed: SealedCeremony;
	try { sealed = app().security.decryptJson<SealedCeremony>(String(state), context); } catch { throw new PasskeyError('This passkey prompt has expired. Try again.'); }
	const age = Date.now() - sealed.issuedAt;
	if (!(age >= 0 && age <= CEREMONY_MS) || sealed.origin !== origin) throw new PasskeyError('This passkey prompt has expired. Try again.');
	return sealed;
}

/** Projects only the fields an account page may display. */
function summary(row: AuthPasskey): PasskeySummary {
	return {
		id: String(row.id),
		name: String(row.name),
		synced: Boolean(row.synced),
		createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
		lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
	};
}
