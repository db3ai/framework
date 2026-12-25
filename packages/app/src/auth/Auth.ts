import { ActiveRecord, EncryptedJsonFieldError, type Database } from '../db';
import type { Knex } from 'knex';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Config } from '../config';
import { AuthProvider, PASSWORD_AUTH_PROVIDER } from './AuthProvider';
import { AuthPasskey } from './AuthPasskey';
import { AuthToken, type AuthTokenUsage, type CreateAuthTokenOptions } from './AuthToken';
import { describeUserAgent } from './describeUserAgent';
import { PasswordResetToken } from './PasswordResetToken';
import { AuthTwoFactor } from './AuthTwoFactor';
import { generateRecoveryCodes, generateTotpSecret, hashRecoveryCode, totpUri } from './totp';
import { factorDigest, factorWindowMs, pendingFactorLimit, useFactorCode, type FactorChallenge } from './twoFactorState';
import { app } from '../server/appContext';
import { defaultPasswordHash, type PasswordHash } from './passwordHash';
import { UserIdentity, type UserIdentityModel } from './UserIdentity';
import { PasskeyError, Passkeys, type AuthenticationResponseJSON, type PasskeySettings } from './Passkeys';
import type * as auth from './contracts';
import { PasswordAuthProvider, resolveAuthProviders } from './providers';

/** Detects a uniqueness conflict from a concurrent or differently collated provider write. */
function isDuplicateProviderWrite(error: unknown): boolean {
	return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY');
}

/**
 * Credentials accepted by the built-in password provider.
 *
 * Apps may include the configured identity field, usually `email`, alongside
 * the password so the auth service can locate the provider row.
 */
export interface PasswordCredentials {
	/**
	 * Plaintext password submitted by the user.
	 */
	password: string;

	/**
	 * Additional credential fields, including the configured identity value.
	 */
	[fieldName: string]: unknown;
}

/**
 * Input used when creating a user through the built-in password provider.
 */
export interface RegisterPasswordInput extends PasswordCredentials {
	/**
	 * Additional user fields accepted by the configured identity model.
	 */
	[fieldName: string]: unknown;
}

/**
 * Backwards-compatible alias for password credentials.
 */
export type AuthCredentials = PasswordCredentials;

/**
 * Backwards-compatible alias for password registration input.
 */
export type RegisterIdentityInput = RegisterPasswordInput;

/**
 * Request payload used to redeem a password reset token.
 *
 * Additional fields allow apps to include the configured identity value, such
 * as an email address, so token redemption can confirm the link belongs to the
 * submitted identity.
 */
export interface ResetPasswordInput {
	[fieldName: string]: unknown;
	token: string;
	password: string;
}

/**
 * Bearer token issued for an authenticated user.
 */
export interface IssuedAuthToken<TIdentity extends UserIdentity = UserIdentity> {
	/**
	 * Token type used in HTTP Authorization headers.
	 */
	type: 'Bearer';

	/**
	 * Plaintext bearer token shown once to the caller.
	 */
	token: string;

	/**
	 * Absolute expiry time, or null for a non-expiring token.
	 */
	expiresAt: Date | null;

	/**
	 * Authenticated identity the token belongs to.
	 */
	user: TIdentity;

	/**
	 * True when the account has signed in before, but never from this browser, system and kind
	 * of device. Hosts use it to email a "new sign-in" alert; an account's first session is false.
	 */
	newDevice: boolean;

	/** The session's id, as account-management lists show it. */
	sessionId: string;
}

/**
 * Password reset token issued for an identity.
 */
export interface IssuedPasswordResetToken<TIdentity extends UserIdentity = UserIdentity> {
	/**
	 * Token purpose marker.
	 */
	type: 'password_reset';

	/**
	 * Plaintext reset token shown once to the caller.
	 */
	token: string;

	/**
	 * Absolute expiry time for the reset token.
	 */
	expiresAt: Date;

	/**
	 * Identity the reset token belongs to.
	 */
	user: TIdentity;
}

/**
 * Options used when issuing a bearer token.
 */
export interface AuthTokenOptions extends CreateAuthTokenOptions {
	/**
	 * Relative token lifetime in milliseconds. Null disables token expiry.
	 */
	expiresInMs?: number | null;
}

export interface PasswordResetTokenOptions {
	/**
	 * Absolute timestamp when the token should stop being usable.
	 */
	expiresAt?: Date;

	/**
	 * Relative token lifetime in milliseconds when an absolute expiry is not supplied.
	 */
	expiresInMs?: number;
}

/**
 * Initial values accepted by an auth request context.
 */
export type AuthRequestContextValues =
	| Map<string, unknown>
	| Record<string, unknown>
	| Iterable<readonly [string, unknown]>;

/**
 * Request-scoped storage used to isolate auth state between concurrent requests.
 */
export interface AuthRequestContext {
	/**
	 * True when code is running inside an active request context.
	 */
	active: boolean;

	/**
	 * Runs a callback with optional initial request-scoped values.
	 *
	 * @param callback - Work to run inside the request context.
	 * @param initialValues - Optional values to seed into the context.
	 * @returns The callback result.
	 */
	run<TResult>(
		callback: () => TResult,
		initialValues?: AuthRequestContextValues,
	): TResult;

	/**
	 * Reads a request-scoped value.
	 *
	 * @param key - Context key to read.
	 * @returns Stored value, or undefined when missing.
	 */
	get<TValue = unknown>(key: string): TValue | undefined;

	/**
	 * Stores a request-scoped value.
	 *
	 * @param key - Context key to write.
	 * @param value - Value to store.
	 * @returns The stored value.
	 */
	set<TValue>(key: string, value: TValue): TValue;

	/**
	 * Reads a value or stores the factory result when missing.
	 *
	 * @param key - Context key to read or populate.
	 * @param factory - Factory used when no value has been stored.
	 * @returns Existing or newly-created value.
	 */
	remember<TValue>(key: string, factory: () => TValue): TValue;
}

/**
 * Runtime options for the framework auth service.
 */
export interface AuthOptions<TIdentity extends UserIdentity = UserIdentity> {
	/**
	 * Database wrapper used for auth persistence.
	 */
	db: Database;

	/**
	 * User identity model for the host app.
	 */
	identityModel?: UserIdentityModel<TIdentity>;

	/**
	 * Provider-link model. Override only when extending provider persistence.
	 */
	providerModel?: typeof AuthProvider;

	/**
	 * Authentication providers enabled for the app.
	 */
	providers?: auth.AuthProviderRegistry<TIdentity>;

	/** Application policy for creating an account from an unlinked provider. */
	allowProviderRegistration?: (email: string) => boolean;

	/**
	 * App config repository used to read `auth.providers` when explicit
	 * providers are not supplied.
	 */
	config?: Config;

	/**
	 * Password hashing service for password provider credentials.
	 */
	passwordHash?: PasswordHash;

	/**
	 * Bearer token model.
	 */
	tokenModel?: typeof AuthToken;

	/**
	 * Default bearer token lifetime in milliseconds. Null disables expiry.
	 */
	tokenLifetimeMs?: number | null;

	/**
	 * Password reset token model.
	 */
	passwordResetTokenModel?: typeof PasswordResetToken;

	/**
	 * Authenticator-app second factor model.
	 */
	twoFactorModel?: typeof AuthTwoFactor;

	/** Model override for applications that own a separate passkey table. */
	passkeyModel?: typeof AuthPasskey;

	/** Relying party settings. Defaults to `auth.passkeys` in app config. */
	passkeys?: PasskeySettings;

	/**
	 * Default password reset token lifetime in milliseconds.
	 */
	passwordResetTokenLifetimeMs?: number;

	/**
	 * Request context used to isolate current-user state.
	 */
	requestContext?: AuthRequestContext;
}

/**
 * Error thrown when registration would duplicate an existing identity.
 */
export class AuthIdentityExistsError extends Error {
	/**
	 * Creates an identity duplication error.
	 *
	 * @param field - Logical identity field that collided.
	 * @param value - Submitted identity value.
	 */
	constructor(
		public readonly field: string,
		public readonly value: unknown,
	) {
		super(`An identity already exists for ${field}.`);
		this.name = 'AuthIdentityExistsError';
	}
}

/**
 * Error thrown when code attempts to use a disabled auth provider.
 */
/**
 * Raised when a verified provider identity already signs in to a different account.
 * It names that account so the app can offer to merge it with {@link Auth.mergeUsers}.
 */
export class AuthProviderLinkedError extends AuthIdentityExistsError {
	/**
	 * @param provider - Provider name, such as google.
	 * @param providerUserId - Provider-owned account id that was verified.
	 * @param userId - Primary key of the account the identity already signs in to.
	 */
	constructor(
		public readonly provider: string,
		public readonly providerUserId: string,
		public readonly userId: string,
	) {
		super('provider', `${provider}:${providerUserId}`);
		this.name = 'AuthProviderLinkedError';
	}
}

/** Raised when a merge lacks distinct accounts or live recent session proof. */
export class AuthMergeError extends Error {
	/**
	 * @param reason - The invalid account pair or session proof.
	 */
	constructor(public readonly reason: 'accounts' | 'sessions') {
		super(reason === 'accounts'
			? 'Merging needs two different saved accounts.'
			: 'Sign in to both accounts again before merging.');
		this.name = 'AuthMergeError';
	}
}

/** Options for {@link Auth.mergeUsers}. */
export interface MergeUsersOptions {
	/**
	 * Moves app-owned rows (memberships, history) from one account to the other inside
	 * the merge transaction, before the merged account is deleted.
	 */
	moveData?: (transaction: Knex.Transaction, fromId: string, intoId: string) => Promise<void>;
	/**
	 * Checks two live, recently issued sessions inside the merge transaction.
	 * Trusted callers may establish both proofs separately.
	 */
	sessions?: {
		/** Session of the account being removed. */
		sourceToken: string;
		/** Session of the account that survives. */
		destinationToken: string;
		/** Maximum session age in milliseconds. */
		maxAgeMs: number;
	};
}

export class AuthProviderNotConfiguredError extends Error {
	/**
	 * Creates a provider configuration error.
	 *
	 * @param provider - Provider name that is not enabled.
	 */
	constructor(public readonly provider: string) {
		super(`Auth provider "${provider}" is not configured.`);
		this.name = 'AuthProviderNotConfiguredError';
	}
}

/**
 * Error thrown when unlinking a provider would leave a user unable to log in.
 */
export class AuthLastProviderError extends Error {
	/**
	 * Creates a last-provider removal error.
	 */
	constructor() {
		super('Cannot remove the last authentication provider from a user.');
		this.name = 'AuthLastProviderError';
	}
}

/**
 * Thrown by `issueTokenForPassword` and `issueTokenForProvider` when the account has two-factor
 * sign-in on. No session exists yet: the host asks for a code and passes it, with `challenge`,
 * to {@link Auth.completeTwoFactor}. The challenge is sealed with the app key and lasts 5 minutes.
 */
export class TwoFactorRequiredError extends Error {
	constructor(readonly challenge: string) {
		super('Enter the code from your authenticator app.');
		this.name = 'TwoFactorRequiredError';
	}
}

/** Thrown when a two-factor code, recovery code or challenge is wrong or expired. */
export class TwoFactorCodeError extends Error {
	constructor(message = 'That code is not right. Try the newest code from your authenticator app.') {
		super(message);
		this.name = 'TwoFactorCodeError';
	}
}

/** Signals a temporary account-wide limit on second-factor attempts. */
export class TwoFactorLimitedError extends TwoFactorCodeError {
	/** Gives callers a safe retry explanation. */
	constructor() { super('Too many two-factor attempts. Try again later.'); this.name = 'TwoFactorLimitedError'; }
}

/** Signals a missing or unusable persistent encryption key. */
export class TwoFactorUnavailableError extends Error {
	/** Keeps key details out of authentication responses. */
	constructor() { super('Two-factor sign-in is unavailable.'); this.name = 'TwoFactorUnavailableError'; }
}

/** Prevents enrollment from replacing an active authenticator. */
export class TwoFactorEnabledError extends Error {
	/** Gives callers a safe conflict explanation. */
	constructor() { super('Two-factor sign-in is already on.'); this.name = 'TwoFactorEnabledError'; }
}

/** Where an account's two-factor sign-in stands. */
export interface TwoFactorStatus {
	enabled: boolean;
	/** Unused recovery codes left. */
	recoveryCodesLeft: number;
}

/** How long a sign-in waits for its second-factor code. */
const TWO_FACTOR_CONTEXT = { additionalAuthenticatedData: 'auth:two-factor-challenge' };

export const AUTH_USER_CONTEXT_KEY = 'auth.user';
const AUTH_TOKEN_CONTEXT_KEY_PREFIX = 'auth.token';
const AUTH_TOKEN_RECORD_CONTEXT_KEY = 'auth.token.record';

/**
 * Authentication service for the current app/request scope.
 */
export class Auth<TIdentity extends UserIdentity = UserIdentity> {
	readonly #fallbackScope = new AsyncLocalStorage<{ user: TIdentity | null; token: AuthToken | null }>();
	private fallbackAuthenticatedUser: TIdentity | null = null;
	private fallbackAuthenticatedToken: AuthToken | null = null;
	private readonly db: Database;
	private readonly IdentityModel: UserIdentityModel<TIdentity>;
	private readonly ProviderModel: typeof AuthProvider;
	private readonly TokenModel: typeof AuthToken;
	private readonly PasswordResetTokenModel: typeof PasswordResetToken;
	private readonly TwoFactorModel: typeof AuthTwoFactor;
	private readonly PasskeyModel: typeof AuthPasskey;
	/** Passkey enrollment, sign-in and account-owned credential management. */
	readonly passkeys: Passkeys;
	private readonly providerRegistry: Record<string, auth.AuthProviderDriver<unknown, TIdentity>>;
	private readonly allowProviderRegistration?: (email: string) => boolean;
	private readonly passwordHash: PasswordHash;
	private readonly tokenLifetimeMs: number | null;
	private readonly passwordResetTokenLifetimeMs: number;
	private readonly requestContext?: AuthRequestContext;

	/**
	 * Creates an auth service bound to a database and provider registry.
	 *
	 * @param options - Auth runtime options.
	 */
	constructor(options: AuthOptions<TIdentity>) {
		this.db = options.db;
		this.allowProviderRegistration = options.allowProviderRegistration;
		this.IdentityModel = options.identityModel
			?? (UserIdentity as unknown as UserIdentityModel<TIdentity>);
		this.ProviderModel = options.providerModel ?? AuthProvider;
		this.TokenModel = options.tokenModel ?? AuthToken;
		this.PasswordResetTokenModel = options.passwordResetTokenModel ?? PasswordResetToken;
		this.TwoFactorModel = options.twoFactorModel ?? AuthTwoFactor;
		this.PasskeyModel = options.passkeyModel ?? AuthPasskey;
		this.passkeys = new Passkeys({
			knex: () => this.db.knex,
			model: this.PasskeyModel,
			settings: () => options.passkeys ?? options.config?.get<PasskeySettings>('auth.passkeys'),
			lockAccount: async (id, transaction) => Boolean(await this.#lockIdentity(id, transaction)),
		});
		this.passwordHash = options.passwordHash ?? defaultPasswordHash;
		this.providerRegistry = resolveAuthProviders<TIdentity>(
			options.providers ?? options.config?.get<auth.AuthProviderRegistry<TIdentity>>('auth.providers') ?? {
				[PASSWORD_AUTH_PROVIDER]: true,
			},
			{
				identityModel: this.IdentityModel,
				providerModel: this.ProviderModel,
				passwordHash: this.passwordHash,
			},
		);
		this.tokenLifetimeMs = options.tokenLifetimeMs ?? 30 * 24 * 60 * 60 * 1000;
		this.passwordResetTokenLifetimeMs = options.passwordResetTokenLifetimeMs ?? 60 * 60 * 1000;
		this.requestContext = options.requestContext;
	}

	/**
	 * Hashes a plaintext password using the configured auth password service.
	 *
	 * @param plainText - Plaintext password to hash.
	 * @returns Stored password hash.
	 */
	hashPassword(plainText: string): Promise<string> {
		return this.passwordHash.hash(plainText);
	}

	/**
	 * Verifies a plaintext password against a stored password hash.
	 *
	 * @param plainText - Plaintext password supplied by the user.
	 * @param hash - Stored password hash.
	 * @returns True when the password matches.
	 */
	verifyPassword(plainText: string, hash: string): Promise<boolean> {
		return this.passwordHash.verify(plainText, hash);
	}

	/**
	 * Returns configured authentication provider names.
	 *
	 * @returns Enabled provider names.
	 */
	configuredProviders(): string[] {
		return Object.keys(this.providerRegistry);
	}

	/**
	 * True when a user is currently authenticated.
	 */
	get check(): boolean {
		return this.user !== null;
	}

	/**
	 * The currently authenticated user, or null when no user is authenticated.
	 */
	get user(): TIdentity | null {
		if (this.requestContext?.active) {
			return this.requestContext.get<TIdentity | null>(AUTH_USER_CONTEXT_KEY) ?? null;
		}

		const scope = this.#fallbackScope.getStore();
		return scope ? scope.user : this.fallbackAuthenticatedUser;
	}

	/**
	 * Returns the bearer-token record authenticated for the current request.
	 */
	get token(): AuthToken | null {
		if (this.requestContext?.active) {
			return this.requestContext.get<AuthToken | null>(AUTH_TOKEN_RECORD_CONTEXT_KEY) ?? null;
		}

		const scope = this.#fallbackScope.getStore();
		return scope ? scope.token : this.fallbackAuthenticatedToken;
	}

	/**
	 * Runs work inside an isolated auth scope.
	 *
	 * HTTP routes should use this so `auth.user` cannot bleed between concurrent
	 * requests on the shared app singleton.
	 *
	 * @param user - User to expose as authenticated inside the callback.
	 * @param callback - Work to run inside the auth scope.
	 * @returns The callback result.
	 */
	runWithUser<TResult>(
		user: TIdentity | null,
		callback: () => TResult,
	): TResult {
		if (this.requestContext) {
			return this.requestContext.run(callback, {
				[AUTH_USER_CONTEXT_KEY]: user,
			});
		}

		return this.#fallbackScope.run({ user, token: null }, callback);
	}

	/**
	 * Attempts to authenticate password credentials and stores the user on success.
	 *
	 * @param credentials - Password provider credentials.
	 * @returns True when credentials authenticated successfully.
	 */
	async attempt(credentials: PasswordCredentials): Promise<boolean> {
		return await this.authenticatePassword(credentials) !== null;
	}

	/**
	 * Authenticates password credentials and returns the user on success.
	 *
	 * @param credentials - Password provider credentials.
	 * @returns Authenticated user, or null when credentials fail.
	 */
	async authenticate(credentials: PasswordCredentials): Promise<TIdentity | null> {
		return this.authenticatePassword(credentials);
	}

	/**
	 * Authenticates password credentials and returns the user on success.
	 *
	 * @param credentials - Password provider credentials.
	 * @returns Authenticated user, or null when credentials fail.
	 */
	async authenticatePassword(credentials: PasswordCredentials): Promise<TIdentity | null> {
		return this.authenticateProvider(PASSWORD_AUTH_PROVIDER, credentials);
	}

	/**
	 * Authenticates credentials and creates a bearer token on success.
	 *
	 * @param credentials - Password provider credentials.
	 * @param options - Token creation options.
	 * @returns Issued token, or null when credentials fail.
	 */
	async issueToken(
		credentials: PasswordCredentials,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity> | null> {
		return this.issueTokenForPassword(credentials, options);
	}

	/**
	 * Authenticates password credentials and creates a bearer token on success.
	 *
	 * @param credentials - Password provider credentials.
	 * @param options - Token creation options.
	 * @returns Issued token, or null when credentials fail.
	 */
	async issueTokenForPassword(
		credentials: PasswordCredentials,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity> | null> {
		const user = await this.authenticatePassword(credentials);

		if (!user) {
			return null;
		}

		return this.issueAfterSecondFactor(user, options);
	}

	/**
	 * Authenticates through a configured provider and creates a bearer token.
	 *
	 * @param provider - Configured provider name.
	 * @param input - Provider-specific credential payload.
	 * @param options - Token creation options.
	 * @returns Issued token, or null when provider verification fails.
	 */
	async issueTokenForProvider(
		provider: string,
		input: unknown,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity> | null> {
		const user = await this.authenticateProvider(provider, input);

		if (!user) {
			return null;
		}

		return this.issueAfterSecondFactor(user, options);
	}

	/**
	 * Signs in to an existing provider link without enrolling an account.
	 * Account settings use this when another existing identity must prove its sign-in.
	 */
	async issueTokenForLinkedProvider(
		provider: string,
		input: unknown,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity> | null> {
		const profile = await this.verifyProvider(provider, input, null);
		const linked = profile && await this.findProvider(profile.provider, profile.providerUserId);
		const user = profile && linked && await this.persistProviderSignIn(profile, linked);
		if (!user || !linked?.id) {
			this.logout();
			return null;
		}
		return this.issueAfterSecondFactor(user, options, linked.id);
	}

	/**
	 * Creates a new password-backed identity and returns its first bearer token.
	 *
	 * @param input - User fields and password provider credential.
	 * @param options - Token creation options.
	 * @returns Issued token for the new user.
	 */
	async register(
		input: RegisterPasswordInput,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity>> {
		return this.registerWithPassword(input, options);
	}

	/**
	 * Creates a new user and links the built-in password provider.
	 *
	 * @param input - User fields and password provider credential.
	 * @param options - Token creation options.
	 * @returns Issued token for the new user.
	 */
	async registerWithPassword(
		input: RegisterPasswordInput,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity>> {
		// Confirm that the configured provider can write a password before saving the account.
		this.passwordProvider();

		const identity = this.normalizedIdentity(input);

		if (identity) {
			const existing = await this.findIdentity(input);

			if (existing) {
				throw new AuthIdentityExistsError(this.IdentityModel.identityField, identity);
			}
		}

		const {
			password: _password,
			...userInput
		} = input;

		const user = new this.IdentityModel({}, {
			db: this.db.knex,
		});
		user.assignFromRequest(userInput, { guarded: [...(this.IdentityModel.requestGuarded ?? []), 'emailVerifiedAt', 'rememberToken', 'twoFactorSecret', 'twoFactorRecoveryCodes', 'twoFactorConfirmedAt'] });

		await user.save();
		await this.setPasswordProvider(user, input.password);
		await this.login(user);

		return this.createToken(user, options);
	}

	/**
	 * Returns the authentication providers linked to a user.
	 *
	 * @param user - User whose providers should be loaded.
	 * @returns Provider rows linked to the user.
	 */
	async providersFor(user: TIdentity): Promise<AuthProvider[]> {
		const userId = this.userPrimaryKey(user);

		if (!userId) return [];

		return this.ProviderModel
			.query(this.db.knex)
			.where('userId', userId)
			.orderBy('createdAt', 'asc')
			.all() as Promise<AuthProvider[]>;
	}

	/**
	 * Links a configured provider to an existing user.
	 *
	 * @param user - User receiving the new provider link.
	 * @param provider - Configured provider name.
	 * @param input - Provider-specific credential payload.
	 * @returns Linked provider row, or null when verification fails.
	 */
	async linkProvider(
		user: TIdentity,
		provider: string,
		input: unknown,
	): Promise<AuthProvider | null> {
		const driver = this.requireProvider(provider);

		if (hasProviderLink(driver)) {
			return ActiveRecord.withDb(this.db.knex, () => driver.link(user, input));
		}

		const profile = await this.verifyProvider(provider, input, user);

		if (!profile) return null;

		return this.saveLinkedProvider(user, profile);
	}

	/** Adds a missing password provider for an authorized account without replacing a current password. */
	async addPasswordProvider(user: TIdentity, password: string): Promise<AuthProvider> {
		const userId = this.userPrimaryKey(user);
		if (!userId) throw new Error('The account is unavailable.');
		// An overlapping add must not replace the winner's credential or create a second password provider.
		const provider = await this.db.knex.transaction(async transaction => {
			const account = await this.#lockIdentity(userId, transaction);
			if (!account) throw new Error('The account is unavailable.');
			if (await this.ProviderModel.query(transaction).where('userId', userId).where('provider', PASSWORD_AUTH_PROVIDER).first()) {
				throw new AuthIdentityExistsError('provider', PASSWORD_AUTH_PROVIDER);
			}
			return ActiveRecord.withDb(transaction, () => this.passwordProvider().setPassword(account, password));
		});
		provider.setDb(this.db.knex);
		return provider;
	}

	/**
	 * Removes one provider from a user while preserving at least one login path.
	 *
	 * @param user - User whose provider should be removed.
	 * @param providerIdOrName - Provider row id or provider name to remove.
	 * @returns True when a provider row was deleted.
	 */
	async unlinkProvider(user: TIdentity, providerIdOrName: string): Promise<boolean> {
		const userId = this.userPrimaryKey(user);
		if (!userId) return false;
		// Concurrent removals must observe the first deletion before deciding whether another login survives.
		return this.db.knex.transaction(async transaction => {
			if (!await this.#lockIdentity(userId, transaction)) return false;
			const providers = await this.ProviderModel.query(transaction).where('userId', userId).all();
			const provider = providers.find(candidate => candidate.id === providerIdOrName || candidate.provider === providerIdOrName);
			if (!provider) return false;
			if (providers.length <= 1) throw new AuthLastProviderError();
			await provider.delete(transaction);
			await this.invalidatePendingFactors(userId, transaction);
			return true;
		});
	}

	/**
	 * Merges one account into another, for a person who proved they control both
	 * (for example with a fresh Google sign-in that {@link AuthProviderLinkedError} named).
	 * The surviving account keeps its email, password and providers; sign-in providers it
	 * lacks move across (never password, which is keyed by the merged account's email).
	 * App data moves through `moveData`, then the merged account, its sessions, other
	 * logins and recovery links are deleted.
	 *
	 * @param fromId - Primary key of the account to merge and delete, such as `AuthProviderLinkedError.userId`.
	 * @param into - Account that remains.
	 * @param options - App data transfer and optional recent session proofs.
	 * @example
	 * await app.auth.mergeUsers(error.userId, current, { moveData: (trx, from, into) => trx('memberships').where('user_id', from).update({ user_id: into }) });
	 */
	async mergeUsers(fromId: string, into: TIdentity, options: MergeUsersOptions = {}): Promise<void> {
		const intoId = this.userPrimaryKey(into);
		if (!fromId || !intoId || fromId === intoId) throw new AuthMergeError('accounts');
		const proof = options.sessions;
		if (proof && (!Number.isSafeInteger(proof.maxAgeMs) || proof.maxAgeMs <= 0)) {
			throw new AuthMergeError('sessions');
		}
		// Serialize account changes before moving app rows. Data, provider ownership and source
		// deletion must commit together so no account loses access after a later write fails.
		await this.db.knex.transaction(async transaction => {
			const [firstId, secondId] = fromId < intoId ? [fromId, intoId] : [intoId, fromId];
			const first = await this.#lockIdentity(firstId, transaction);
			const second = await this.#lockIdentity(secondId, transaction);
			if (!first || !second || this.userPrimaryKey(first) === this.userPrimaryKey(second)) {
				throw new AuthMergeError('accounts');
			}
			if (proof) {
				await this.#requireMergeSession(transaction, proof.sourceToken, fromId, proof.maxAgeMs);
				await this.#requireMergeSession(transaction, proof.destinationToken, intoId, proof.maxAgeMs);
			}
			await options.moveData?.(transaction, fromId, intoId);
			const kept = new Set((await this.ProviderModel.query(transaction).where('userId', intoId).all()).map(row => row.provider));
			for (const provider of await this.ProviderModel.query(transaction).where('userId', fromId).all()) {
				if (provider.provider === PASSWORD_AUTH_PROVIDER || kept.has(provider.provider)) await provider.delete(transaction);
				else await this.ProviderModel.query(transaction).where(this.ProviderModel.primaryKey, provider.id).patch({ userId: intoId });
			}
			await this.TokenModel.query(transaction).where('userId', fromId).forceDelete();
			await this.PasswordResetTokenModel.query(transaction).where('userId', fromId).forceDelete();
			await this.TwoFactorModel.query(transaction).where('userId', fromId).delete();
			// Older consumers can still merge before applying the passkey expansion.
			if (await transaction.schema.hasTable(this.PasskeyModel.table)) {
				await this.PasskeyModel.query(transaction).where('userId', fromId).patch({ userId: intoId });
			}
			await this.IdentityModel.query(transaction).where(this.IdentityModel.primaryKey, fromId).forceDelete();
		});
		this.#forgetRevokedUser(fromId);
	}

	/** Locks and validates the recent session of the exact account being merged. */
	async #requireMergeSession(transaction: Knex.Transaction, token: string, userId: string, maxAgeMs: number): Promise<void> {
		if (typeof token !== 'string' || !token || token.length > 4096) throw new AuthMergeError('sessions');
		const row = await this.TokenModel.query(transaction).where('tokenHash', AuthToken.hashToken(token))
			.where('userId', userId).toKnex().forUpdate().first();
		const session = row ? this.TokenModel.fromDb(row, transaction) : null;
		const now = new Date();
		const age = now.getTime() - (session?.createdAt?.getTime() ?? Number.NEGATIVE_INFINITY);
		if (!session?.isActive(now) || !Number.isFinite(age) || age < 0 || age > maxAgeMs) {
			throw new AuthMergeError('sessions');
		}
	}

	/**
	 * Creates or replaces the built-in password provider for a user.
	 *
	 * @param user - User who owns the password provider.
	 * @param password - New plaintext password to hash and store.
	 * @returns Saved password provider row.
	 */
	async setPasswordProvider(user: TIdentity, password: string): Promise<AuthProvider> {
		return ActiveRecord.withDb(this.db.knex, () => {
			return this.passwordProvider().setPassword(user, password);
		});
	}

	/**
	 * Changes a user's password provider after verifying the current password.
	 * Password replacement, recovery-link invalidation and revocation of every
	 * bearer session (including the current session) commit together.
	 *
	 * @param user - User whose password should change.
	 * @param currentPassword - Current plaintext password for verification.
	 * @param nextPassword - Replacement plaintext password.
	 * @returns True when the password was changed.
	 */
	async changePasswordProvider(
		user: TIdentity,
		currentPassword: string,
		nextPassword: string,
	): Promise<boolean> {
		return (await this.#changePassword(user, currentPassword, nextPassword, undefined, () => true)) === true;
	}

	/**
	 * Replaces the current password and issues a new bearer in the same transaction.
	 * Call this after authenticating the current session. All earlier sessions are revoked.
	 */
	async changePasswordAndCreateToken(
		user: TIdentity,
		sessionId: string,
		currentPassword: string,
		nextPassword: string,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity> | null> {
		if (!sessionId) return null;
		return this.#changePassword(user, currentPassword, nextPassword, sessionId, (lockedUser, transaction) =>
			this.persistToken(lockedUser, options, transaction));
	}

	/** Runs the credential transition and its optional issuance on the owning connection. */
	async #changePassword<T>(
		user: TIdentity,
		currentPassword: string,
		nextPassword: string,
		sessionId: string | undefined,
		finish: (user: TIdentity, transaction: Knex.Transaction) => T | Promise<T>,
	): Promise<T | null> {
		const userId = this.userPrimaryKey(user);
		if (!userId) return null;

		// Transaction invariant: Avoid changing a password while old recovery tokens/sessions or password
		// suspension state remain valid after a later invalidation failure.
		const changed = await this.db.knex.transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const lockedUser = await this.#lockIdentity(userId, transaction);
			if (!lockedUser) return null;
			if (sessionId !== undefined) {
				const session = await this.TokenModel.query(transaction).where('id', sessionId).where('userId', userId).forUpdate().first();
				if (!session?.isActive()) return null;
			}
			if (!await this.passwordProvider().changePassword(lockedUser, currentPassword, nextPassword)) return null;
			await this.#invalidatePasswordRecovery(userId, transaction);
			return finish(lockedUser, transaction);
		}));

		if (changed !== null) this.#forgetRevokedUser(userId);
		return changed;
	}

	/**
	 * Authenticates through a non-password provider and stores the user on success.
	 *
	 * @param provider - Configured provider name.
	 * @param input - Provider-specific credential payload.
	 * @returns Authenticated user, or null when verification fails.
	 */
	async authenticateProvider(
		provider: string,
		input: unknown,
	): Promise<TIdentity | null> {
		const profile = await this.verifyProvider(provider, input, null);

		if (!profile) {
			this.logout();
			return null;
		}

		const linked = await this.findProvider(profile.provider, profile.providerUserId);
		let user: TIdentity | null;
		try {
			user = await this.persistProviderSignIn(profile, linked);
		} catch (error) {
			if (!isDuplicateProviderWrite(error) && !(error instanceof AuthIdentityExistsError)) throw error;
			const winner = await this.findProvider(profile.provider, profile.providerUserId);
			if (linked || !winner) {
				if (error instanceof AuthIdentityExistsError) throw error;
				throw new AuthIdentityExistsError('provider', profile.provider);
			}
			user = await this.persistProviderSignIn(profile, winner);
		}
		user?.setDb(this.db.knex);
		if (user) this.setAuthenticatedUser(user);
		else this.logout();
		return user;
	}

	/** Persists the first provider link with its account or rechecks an owned link before sign-in. */
	private async persistProviderSignIn(profile: auth.AuthProviderProfile, linked: AuthProvider | null): Promise<TIdentity | null> {
		// Failure to persist the first link must roll back its newly created account. An existing link may be removed while proof is verified.
		return this.db.knex.transaction(async transaction => {
			const user = linked
				? await this.#lockIdentity(String(linked.userId), transaction)
				: await this.createIdentityForProvider(profile, transaction);
			if (!user) return null;
			const userId = this.userPrimaryKey(user);
			const current = linked ? await this.findProvider(profile.provider, profile.providerUserId, transaction) : null;
			if (linked && (!current || current.userId !== userId)) return null;
			const record = current ?? new this.ProviderModel({}, { db: transaction });
			record.userId = userId;
			record.applyProfile(profile);
			record.markUsed();
			await record.save();
			this.applyProviderProfileDefaults(user, profile);
			user.lastLoginAt = new Date();
			await user.save();
			return user;
		});
	}

	/**
	 * Creates a single-use password reset token for an already-loaded identity.
	 *
	 * Callers should find the identity at the request boundary and pass the
	 * loaded model here so token creation only owns token persistence.
	 *
	 * @param user - Identity receiving the reset token.
	 * @param options - Reset token creation options.
	 * @returns Issued password reset token.
	 */
	async createPasswordResetToken(
		user: TIdentity,
		options: PasswordResetTokenOptions = {},
	): Promise<IssuedPasswordResetToken<TIdentity>> {
		return this.#storePasswordResetToken(user, options, this.db.knex);
	}

	/**
	 * Creates a proof alongside private delivery data in the caller-owned transaction.
	 * Deliver only after commit. A changed address leaves the transaction without a proof.
	 */
	async createPasswordResetTokenInTransaction(
		user: TIdentity, transaction: Database, options: PasswordResetTokenOptions = {},
	): Promise<IssuedPasswordResetToken<TIdentity> | null> {
		if (!transaction.knex.isTransaction) throw new Error('Password reset delivery requires an active transaction.');
		const userId = this.userPrimaryKey(user);
		if (!userId) return null;
		const current = await this.#lockIdentity(userId, transaction.knex);
		if (!current || this.userIdentityValue(current) !== this.userIdentityValue(user)) return null;
		return this.#storePasswordResetToken(current, options, transaction.knex);
	}

	/** Checks a previously issued proof against the canonical account and current recovery address. */
	async isPasswordResetTokenUsable(user: TIdentity, token: string): Promise<boolean> {
		const userId = this.userPrimaryKey(user);
		const email = this.userIdentityValue(user);
		if (!userId || !email || !token || token.length > 4096) return false;
		const current = await this.IdentityModel.query(this.db.knex).where(this.IdentityModel.primaryKey, userId).first() as TIdentity | null;
		if (!current || this.userIdentityValue(current) !== email) return false;
		const proof = await this.PasswordResetTokenModel.query(this.db.knex).where({
			userId, email, tokenHash: this.PasswordResetTokenModel.hashToken(token),
		}).first() as PasswordResetToken | null;
		return Boolean(proof?.isUsable());
	}

	/** Persists a fresh secret's digest on the exact connection chosen by the caller. */
	async #storePasswordResetToken(user: TIdentity, options: PasswordResetTokenOptions, connection: Knex): Promise<IssuedPasswordResetToken<TIdentity>> {
		this.requireProvider(PASSWORD_AUTH_PROVIDER);

		const userId = this.userPrimaryKey(user);
		const email = this.userIdentityValue(user);

		if (!userId) {
			throw new Error('Cannot create a password reset token for a user without an ID.');
		}

		if (!email) {
			throw new Error('Cannot create a password reset token for a user without an email.');
		}

		const token = this.PasswordResetTokenModel.generatePlainTextToken();
		const expiresAt = options.expiresAt ?? this.defaultPasswordResetTokenExpiry(options.expiresInMs);
		const tokenRecord = new this.PasswordResetTokenModel({
			userId,
			email,
			tokenHash: this.PasswordResetTokenModel.hashToken(token),
			expiresAt,
		}, {
			db: connection,
		});

		await tokenRecord.save();

		return {
			type: 'password_reset',
			token,
			expiresAt,
			user,
		};
	}

	/**
	 * Resets the password provider using a valid password reset token.
	 * Serializes recovery for an account and atomically invalidates every existing
	 * session and recovery link. Failed validation leaves credentials unchanged.
	 *
	 * @param input - Reset token, new password, and optional identity value.
	 * @returns Identity whose password changed, or null when redemption fails.
	 */
	async resetPassword(input: ResetPasswordInput): Promise<TIdentity | null> {
		this.requireProvider(PASSWORD_AUTH_PROVIDER);

		if (!input.token || !input.password) {
			return null;
		}

		const tokenRecord = await this.PasswordResetTokenModel
			.query(this.db.knex)
			.where('tokenHash', this.PasswordResetTokenModel.hashToken(input.token))
			.first() as PasswordResetToken | null;

		if (!tokenRecord || !tokenRecord.isUsable()) {
			return null;
		}

		if (!tokenRecord.userId) return null;
		// Transaction invariant: Avoid redeeming a recovery token twice or changing the password without
		// invalidating old recovery/session credentials and suspension state.
		const user = await this.db.knex.transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const lockedUser = await this.#lockIdentity(tokenRecord.userId!, transaction);
			if (!lockedUser) return null;

			// A locking read sees a competing redemption's committed state after
			// waiting for the account lock, including under repeatable-read SQL.
			const row = await this.PasswordResetTokenModel.query(transaction)
				.where('id', tokenRecord.id).toKnex().forUpdate().first();
			const current = row ? this.PasswordResetTokenModel.fromDb(row, transaction) : null;
			if (!current?.isUsable() || !await this.passwordResetIdentityMatches(input, lockedUser)) return null;

			await this.passwordProvider().recoverPassword(lockedUser, input.password);
			await this.#invalidatePasswordRecovery(tokenRecord.userId!, transaction);
			return lockedUser;
		}));

		if (user) {
			user.setDb(this.db.knex);
			this.#forgetRevokedUser(this.userPrimaryKey(user)!);
		}
		return user;
	}

	/** Locks the account row to serialize concurrent password replacements. */
	async #lockIdentity(userId: string, transaction: Knex): Promise<TIdentity | null> {
		const row = await this.IdentityModel.query(transaction)
			.where(this.IdentityModel.primaryKey, userId).toKnex().forUpdate().first();
		return row ? this.IdentityModel.fromDb(row, transaction) as TIdentity : null;
	}

	/** Invalidates recovery links and sessions within the password transaction. */
	async #invalidatePasswordRecovery(userId: string, transaction: Knex.Transaction): Promise<void> {
		await this.PasswordResetTokenModel.query(transaction)
			.where('userId', userId).whereNull('usedAt').patch({ usedAt: new Date() });
		await this.#revokeTokens(userId, transaction);
		await this.invalidatePendingFactors(userId, transaction);
	}

	/** Clears outstanding primary proof after password replacement or provider removal. */
	private async invalidatePendingFactors(userId: string, transaction: Knex.Transaction): Promise<void> {
		const factor = await this.readTwoFactor(userId, transaction, true);
		if (factor?.secret?.pending?.length) {
			factor.secret = { ...factor.secret, pending: [] };
			await factor.save();
		}
	}

	/** Applies session revocation on the owning connection or password transaction. */
	async #revokeTokens(userId: string, connection: Knex): Promise<number> {
		return this.TokenModel.query(connection)
			.where('userId', userId).whereNull('revokedAt').patch({ revokedAt: new Date() });
	}

	/** Discards cached bearer authentication after committed account revocation. */
	#forgetRevokedUser(userId: string): void {
		this.#forgetBearerChecks();
		if (this.user && this.userPrimaryKey(this.user) === userId) this.logout();
	}

	/** Starts a new generation of bearer checks in the same request after revocation. */
	#forgetBearerChecks(): void {
		if (this.requestContext?.active) {
			const key = `${AUTH_TOKEN_CONTEXT_KEY_PREFIX}.${this.TokenModel.table}.revision`;
			this.requestContext.set(key, (this.requestContext.get<number>(key) ?? 0) + 1);
		}
	}

	/** Whether the account signs in with a second factor, and how many recovery codes are left. */
	async twoFactorStatus(user: TIdentity): Promise<TwoFactorStatus> {
		const row = await this.TwoFactorModel.query(this.db.knex).where('userId', this.requireUserId(user))
			.whereNotNull('confirmedAt').toKnex().first('recovery_codes');
		const stored: unknown = row?.recovery_codes;
		const codes: unknown = typeof stored === 'string' ? JSON.parse(stored) : stored;
		return { enabled: !!row, recoveryCodesLeft: Array.isArray(codes) ? codes.length : 0 };
	}

	/**
	 * Starts authenticator-app setup: a new secret, and the otpauth:// address to show as a QR
	 * code. Nothing changes at sign-in until {@link confirmTwoFactor} gets a code from the app.
	 *
	 * @param options.issuer - The app's name, as the authenticator lists it.
	 */
	async startTwoFactor(user: TIdentity, options: { issuer: string }): Promise<{ secret: string; uri: string }> {
		const userId = this.requireUserId(user);
		this.factorSecurity();
		const secret = generateTotpSecret();
		// Serialize setup and confirmation so an active authenticator cannot be overwritten.
		return this.db.knex.transaction(async transaction => {
			const account = await this.#lockIdentity(userId, transaction);
			if (!account) throw new TwoFactorCodeError();
			if (await this.readTwoFactor(userId, transaction, true)) throw new TwoFactorEnabledError();
			await this.TwoFactorModel.query(transaction).where('userId', userId).delete();
			await new this.TwoFactorModel({ userId, secret: { key: secret } }, { db: transaction }).save();
			return { secret, uri: totpUri(secret, { issuer: options.issuer, account: String(account.email ?? userId) }) };
		});
	}

	/**
	 * Finishes setup with a code from the authenticator app, turning two-factor sign-in on.
	 * Returns ten recovery codes, shown once; only their hashes are kept.
	 */
	async confirmTwoFactor(user: TIdentity, code: string): Promise<string[]> {
		return this.changeTwoFactor(user, code, 'confirm');
	}

	/** Turns two-factor sign-in off, which takes a current code or a recovery code. */
	async disableTwoFactor(user: TIdentity, code: string): Promise<void> {
		await this.changeTwoFactor(user, code, 'disable');
	}

	/** Swaps the recovery codes for ten new ones, which takes a current code. */
	async regenerateRecoveryCodes(user: TIdentity, code: string): Promise<string[]> {
		return this.changeTwoFactor(user, code, 'regenerate');
	}

	/** Commits code consumption and the selected enrollment change under one account lock. */
	private async changeTwoFactor(user: TIdentity, code: string, change: 'confirm' | 'disable' | 'regenerate'): Promise<string[]> {
		const userId = this.requireUserId(user);
		// Only one concurrent change can consume a recovery code or move the authenticator step.
		const result = await this.db.knex.transaction(async transaction => {
			if (!await this.#lockIdentity(userId, transaction)) throw new TwoFactorCodeError();
			const row = await this.readTwoFactor(userId, transaction, change !== 'confirm');
			if (!row || Boolean(row.confirmedAt) === (change === 'confirm')) {
				if (change === 'disable') return [];
				throw new TwoFactorCodeError(change === 'confirm' ? 'Start two-factor setup first.' : 'Two-factor sign-in is off.');
			}
			const failure = await this.checkTwoFactorCode(row, code, Date.now());
			if (failure) return failure;
			if (change === 'disable') {
				await row.delete(transaction);
				return [];
			}
			const codes = generateRecoveryCodes();
			row.recoveryCodes = codes.map(hashRecoveryCode);
			row.confirmedAt ??= new Date();
			await row.save();
			return codes;
		});
		if (result instanceof TwoFactorCodeError) throw result;
		return result;
	}

	/**
	 * Finishes a sign-in that threw {@link TwoFactorRequiredError}: checks the code (or a recovery
	 * code, which is then used up) and issues the session.
	 */
	async completeTwoFactor(challenge: string, code: string, options: AuthTokenOptions = {}): Promise<IssuedAuthToken<TIdentity>> {
		const cipher = this.factorSecurity();
		const expired = new TwoFactorCodeError('This sign-in has expired. Sign in again.');
		if (challenge.length > 1000) throw expired;
		let sealed: FactorChallenge;
		try { sealed = cipher.decryptJson(challenge, TWO_FACTOR_CONTEXT); } catch { throw expired; }
		if (!sealed || typeof sealed.userId !== 'string' || typeof sealed.nonce !== 'string' || !Number.isSafeInteger(sealed.expiresAt)) throw expired;
		// Code consumption, challenge removal and session issuance must commit together so an insert failure can be retried.
		const result = await this.db.knex.transaction(async transaction => {
			const user = await this.#lockIdentity(sealed.userId, transaction);
			const now = Date.now();
			if (!user || sealed.expiresAt <= now) throw expired;
			const row = await this.readTwoFactor(sealed.userId, transaction, true);
			const hash = factorDigest(sealed.nonce);
			if (!row?.secret?.pending?.some(item => item.hash === hash && item.expiresAt === sealed.expiresAt)) throw expired;
			const failure = await this.checkTwoFactorCode(row, code, now);
			if (failure) return failure;
			row.secret = { ...row.secret!, pending: row.secret!.pending!.filter(item => item.hash !== hash) };
			await row.save();
			return this.persistToken(user, options, transaction);
		});
		if (result instanceof TwoFactorCodeError) throw result;
		result.user.setDb(this.db.knex);
		this.setAuthenticatedUser(result.user);
		return result;
	}

	/** Issues the session, or asks for the second factor first when the account has one. */
	private async issueAfterSecondFactor(user: TIdentity, options: AuthTokenOptions, requiredLinkId?: string): Promise<IssuedAuthToken<TIdentity>> {
		const userId = this.requireUserId(user);
		this.logout();
		// Lock against confirmation or removal so the first factor alone cannot issue a session during enrollment.
		const result = await this.db.knex.transaction(async transaction => {
			const account = await this.#lockIdentity(userId, transaction);
			if (!account) throw new TwoFactorCodeError('This sign-in has expired. Sign in again.');
			if (requiredLinkId && !await this.ProviderModel.query(transaction).where({ id: requiredLinkId, userId }).first()) {
				throw new TwoFactorCodeError('This sign-in has expired. Sign in again.');
			}
			const row = await this.readTwoFactor(userId, transaction, true);
			if (!row) return this.persistToken(account, options, transaction);
			const now = Date.now();
			const nonce = randomBytes(32).toString('base64url');
			const expiresAt = now + factorWindowMs;
			const challenge = this.factorSecurity().encryptJson({ userId, nonce, expiresAt }, TWO_FACTOR_CONTEXT);
			const pending = (row.secret!.pending ?? []).filter(item => item.expiresAt > now).slice(-(pendingFactorLimit - 1));
			row.secret = { ...row.secret!, pending: [...pending, { hash: factorDigest(nonce), expiresAt }] };
			await row.save();
			return new TwoFactorRequiredError(challenge);
		});
		if (result instanceof TwoFactorRequiredError) throw result;
		result.user.setDb(this.db.knex);
		this.setAuthenticatedUser(result.user);
		return result;
	}

	/** Reads factor state from the connection that holds the account's transition lock. */
	private async readTwoFactor(userId: string, connection: Knex, confirmedOnly: boolean): Promise<AuthTwoFactor | null> {
		const query = this.TwoFactorModel.query(connection).where('userId', userId);
		if (confirmedOnly) query.whereNotNull('confirmedAt');
		try { return await query.first() as AuthTwoFactor | null; }
		catch (error) {
			if (error instanceof EncryptedJsonFieldError) throw new TwoFactorUnavailableError();
			throw error;
		}
	}

	/** Stores failed verification attempts without consuming a pending sign-in. */
	private async checkTwoFactorCode(row: AuthTwoFactor, code: string, now: number): Promise<TwoFactorCodeError | null> {
		const failure = useFactorCode(row, code, now);
		if (failure === 'limited') return new TwoFactorLimitedError();
		if (!failure) return null;
		await row.save();
		return new TwoFactorCodeError();
	}

	/** Resolves persistent encryption before a caller submits or receives factor secrets. */
	private factorSecurity() {
		try { return app().security; } catch { throw new TwoFactorUnavailableError(); }
	}

	private requireUserId(user: TIdentity): string {
		const userId = this.userPrimaryKey(user);
		if (!userId) throw new Error('This needs a saved account.');
		return userId;
	}

	/**
	 * Verifies a user-verified passkey and creates the account's normal bearer session.
	 * Both writes commit together so a failed session insert leaves the prompt usable.
	 */
	async issueTokenForPasskey(
		input: { state: string; response: AuthenticationResponseJSON },
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity>> {
		return this.passkeys.completeSignIn(input, async (userId, transaction) => {
			const user = await this.IdentityModel.query(transaction).where(this.IdentityModel.primaryKey, userId).first() as TIdentity | null;
			if (!user) throw new PasskeyError();
			return this.persistToken(user, options, transaction);
		});
	}

	/**
	 * Creates a bearer token for an already-authenticated identity.
	 *
	 * @param user - Identity receiving the bearer token.
	 * @param options - Token creation options.
	 * @returns Issued bearer token.
	 */
	async createToken(
		user: TIdentity,
		options: AuthTokenOptions = {},
	): Promise<IssuedAuthToken<TIdentity>> {
		return this.persistToken(user, options, this.db.knex);
	}

	/** Writes a bearer token on the connection owned by its authentication transition. */
	private async persistToken(user: TIdentity, options: AuthTokenOptions, connection: Knex): Promise<IssuedAuthToken<TIdentity>> {
		const userId = this.userPrimaryKey(user);

		if (!userId) {
			throw new Error('Cannot create an auth token for a user without an ID.');
		}

		const token = this.TokenModel.generatePlainTextToken();
		const expiresAt = options.expiresAt === undefined
			? this.defaultTokenExpiry(options.expiresInMs)
			: options.expiresAt;
		// Sessions list as "Safari on iPhone"; callers may pass their own names instead.
		const described = describeUserAgent(options.userAgent);
		const browser = options.browser ?? described.browser;
		const operatingSystem = options.operatingSystem ?? described.operatingSystem;
		const device = options.device ?? described.device;
		// Every earlier session counts, ended ones too, so signing out and back in is not "new".
		const earlier = await this.TokenModel.query(connection).where('userId', userId).all() as AuthToken[];
		const newDevice = earlier.length > 0 && !earlier.some(token => token.browser === browser && token.operatingSystem === operatingSystem && token.device === device);
		const tokenRecord = new this.TokenModel({
			userId,
			tokenHash: this.TokenModel.hashToken(token),
			name: options.name,
			ipAddress: options.ipAddress,
			userAgent: options.userAgent,
			browser,
			operatingSystem,
			device,
			location: options.location,
			expiresAt,
		}, {
			db: connection,
		});

		await tokenRecord.save();

		return {
			type: 'Bearer',
			token,
			expiresAt,
			user,
			newDevice,
			sessionId: String(tokenRecord.id),
		};
	}

	/**
	 * Authenticates a bearer token and stores the matching identity on success.
	 *
	 * @param token - Plaintext bearer token.
	 * @param usage - Request metadata observed while authenticating the token.
	 * @returns Authenticated identity, or null when the token is invalid.
	 */
	async authenticateToken(token: string, usage: AuthTokenUsage = {}): Promise<TIdentity | null> {
		const tokenHash = this.TokenModel.hashToken(token);
		/** Loads and records usage for this bearer on its first check. */
		const check = () => this.authenticateTokenHash(tokenHash, usage);
		const verified = await (this.requestContext?.active
			? this.requestContext.remember(this.tokenContextKey(tokenHash), check)
			: check());
		if (!verified) {
			this.logout();
			return null;
		}
		this.setAuthenticatedUser(verified.user);
		this.setAuthenticatedToken(verified.token);
		return verified.user;
	}

	/**
	 * Returns active bearer sessions belonging to a user.
	 *
	 * @param user - Account whose sessions should be listed.
	 * @returns Active, non-expired sessions ordered newest first.
	 */
	async tokensFor(user: TIdentity): Promise<AuthToken[]> {
		const userId = this.userPrimaryKey(user);

		if (!userId) return [];

		const tokens = await this.TokenModel
			.query(this.db.knex)
			.where('userId', userId)
			.whereNull('revokedAt')
			.orderBy('createdAt', 'desc')
			.orderBy('id', 'desc')
			.all() as AuthToken[];

		return tokens.filter(token => token.isActive());
	}

	/**
	 * Revokes all bearer sessions for an account, including the current device.
	 *
	 * Apps must authorize the supplied account before calling this method. Tokens
	 * are rejected on subsequent requests; already-running requests can finish.
	 * Revoked rows are retained for audit. New sign-ins remain possible.
	 *
	 * @param user - Authorized account whose sessions should end.
	 * @returns Number of previously unrevoked token rows changed, including expired rows.
	 * @example
	 * await app.auth.revokeAllTokens(authenticatedUser);
	 */
	async revokeAllTokens(user: TIdentity): Promise<number> {
		const userId = this.userPrimaryKey(user);
		if (!userId) return 0;
		const count = await this.#revokeTokens(userId, this.db.knex);
		this.#forgetRevokedUser(userId);
		return count;
	}

	/**
	 * Revokes one bearer session owned by a user.
	 *
	 * @param user - Account that owns the session.
	 * @param tokenId - Auth token primary key.
	 * @returns True when an active session was revoked.
	 */
	async revokeToken(user: TIdentity, tokenId: string): Promise<boolean> {
		const userId = this.userPrimaryKey(user);

		if (!userId || !tokenId) return false;

		/** Keeps the ownership and revocation checks on both the read and the compare-and-set write. */
		const ownedToken = () => this.TokenModel
			.query(this.db.knex)
			.where('id', tokenId)
			.where('userId', userId)
			.whereNull('revokedAt');

		const token = await ownedToken().first() as AuthToken | null;
		const revokedAt = new Date();
		if (!token || !token.isActive(revokedAt)) return false;

		const revoked = (await ownedToken().patch({ revokedAt })) > 0;
		if (revoked) {
			this.#forgetBearerChecks();
			if (this.token && String(this.token.id) === tokenId) this.logout();
		}
		return revoked;
	}

	/**
	 * Revokes the bearer session authenticated for the current request.
	 *
	 * @returns True when the current session was revoked.
	 */
	async revokeCurrentToken(): Promise<boolean> {
		const token = this.token;

		if (!token || !token.isActive()) return false;

		token.revoke();
		await token.save();
		this.#forgetBearerChecks();
		this.logout();

		return true;
	}

	/**
	 * Builds the request-context key used to memoize bearer-token authentication.
	 *
	 * @param tokenHash - Hashed bearer token.
	 * @returns Request-context cache key.
	 */
	private tokenContextKey(tokenHash: string): string {
		const prefix = `${AUTH_TOKEN_CONTEXT_KEY_PREFIX}.${this.TokenModel.table}`;
		const revision = this.requestContext?.get<number>(`${prefix}.revision`) ?? 0;
		return `${prefix}.${revision}.${tokenHash}`;
	}

	/**
	 * Authenticates a pre-hashed bearer token against persistent auth records.
	 *
	 * @param tokenHash - Hashed bearer token.
	 * @returns Verified account and token, or null when the token is invalid.
	 */
	private async authenticateTokenHash(
		tokenHash: string,
		usage: AuthTokenUsage,
	): Promise<{ user: TIdentity; token: AuthToken } | null> {
		const tokenRecord = await this.TokenModel
			.query(this.db.knex)
			.where('tokenHash', tokenHash)
			.first() as AuthToken | null;

		if (!tokenRecord || !tokenRecord.isActive()) return null;

		const user = await this.IdentityModel.findByPk(
			tokenRecord.userId,
			this.db.knex,
		);

		if (!user) return null;

		tokenRecord.markUsed(new Date(), usage);
		await tokenRecord.save();
		this.setAuthenticatedToken(tokenRecord);
		await this.login(user);

		return { user, token: tokenRecord };
	}

	/**
	 * Marks a user model as authenticated.
	 *
	 * @param user - User to mark as authenticated.
	 * @returns The saved authenticated user.
	 */
	async login(user: TIdentity): Promise<TIdentity> {
		this.setAuthenticatedUser(user);
		user.setDb(this.db.knex);
		user.lastLoginAt = new Date();
		await user.save();
		return user;
	}

	/**
	 * Clears the authenticated user.
	 */
	logout(): void {
		this.setAuthenticatedUser(null);
		this.setAuthenticatedToken(null);
	}

	/**
	 * Returns the authenticated user or throws when auth is missing.
	 *
	 * @returns The current authenticated user.
	 */
	requireUser(): TIdentity {
		const user = this.user;

		if (!user) {
			throw new Error('No authenticated user.');
		}

		return user;
	}

	/**
	 * Verifies provider-specific input and normalizes the returned profile.
	 *
	 * @param provider - Configured provider name.
	 * @param input - Provider-specific credential payload.
	 * @param user - Current user when linking a provider.
	 * @returns Normalized provider profile, or null when verification fails.
	 */
	private async verifyProvider(
		provider: string,
		input: unknown,
		user: TIdentity | null,
	): Promise<auth.AuthProviderProfile | null> {
		const driver = this.requireProvider(provider);

		const profile = await ActiveRecord.withDb(this.db.knex, () => {
			return driver.verify(input);
		});

		if (!profile) return null;

		return {
			...profile,
			provider,
		};
	}

	/**
	 * Resolves a configured provider or throws a configuration error.
	 *
	 * @param provider - Provider name to resolve.
	 * @returns Provider configuration.
	 */
	private requireProvider(provider: string): auth.AuthProviderDriver<unknown, TIdentity> {
		if (!Object.prototype.hasOwnProperty.call(this.providerRegistry, provider)) {
			throw new AuthProviderNotConfiguredError(provider);
		}

		return this.providerRegistry[provider];
	}

	/**
	 * Resolves the configured password provider.
	 *
	 * @returns Password provider driver with password mutation helpers.
	 */
	private passwordProvider(): PasswordAuthProvider<TIdentity> {
		const provider = this.requireProvider(PASSWORD_AUTH_PROVIDER);

		if (!(provider instanceof PasswordAuthProvider)) {
			throw new AuthProviderNotConfiguredError(PASSWORD_AUTH_PROVIDER);
		}

		return provider;
	}

	/**
	 * Saves a verified provider profile onto a user account.
	 *
	 * @param user - User receiving the provider link.
	 * @param profile - Verified provider profile.
	 * @returns Saved provider row.
	 */
	private async saveLinkedProvider(
		user: TIdentity,
		profile: auth.AuthProviderProfile,
	): Promise<AuthProvider> {
		const userId = this.userPrimaryKey(user);

		if (!userId) {
			throw new Error('Cannot link an auth provider to a user without an ID.');
		}

		try {
			// Serialize account-owned links and removals while the unique subject protects ownership across accounts.
			const providerRecord = await this.db.knex.transaction(async transaction => {
				if (!await this.#lockIdentity(userId, transaction)) throw new Error('The account is unavailable.');
				const existing = await this.findProvider(profile.provider, profile.providerUserId, transaction);
				if (existing && existing.userId !== userId) {
					throw new AuthProviderLinkedError(profile.provider, profile.providerUserId, String(existing.userId));
				}
				const record = existing ?? new this.ProviderModel({}, { db: transaction });
				record.userId = userId;
				record.applyProfile(profile);
				await record.save();
				return record;
			});
			providerRecord.setDb(this.db.knex);
			return providerRecord;
		} catch (error) {
			if (!isDuplicateProviderWrite(error)) throw error;
			const existing = await this.findProvider(profile.provider, profile.providerUserId);
			if (existing && existing.userId !== userId) {
				throw new AuthProviderLinkedError(profile.provider, profile.providerUserId, String(existing.userId));
			}
			throw new AuthIdentityExistsError('provider', profile.provider);
		}
	}

	/**
	 * Finds a provider row by provider-owned identity.
	 *
	 * @param provider - Provider name.
	 * @param providerUserId - Provider-owned account id.
	 * @returns Matching provider row, or null.
	 */
	private async findProvider(
		provider: string,
		providerUserId: string,
		connection = this.db.knex,
	): Promise<AuthProvider | null> {
		const linked = await this.ProviderModel
			.query(connection)
			.where('provider', provider)
			.where('providerUserId', providerUserId)
			.first();
		return linked?.provider === provider && linked.providerUserId === providerUserId ? linked : null;
	}

	/**
	 * Creates a user account from a verified external provider profile.
	 *
	 * @param profile - Verified provider profile.
	 * @returns Created identity, or null when no email is available.
	 */
	private async createIdentityForProvider(
		profile: auth.AuthProviderProfile,
		connection: Knex,
	): Promise<TIdentity | null> {
		const email = profile.email ? normalizeIdentity(profile.email) : null;

		if (!email || this.allowProviderRegistration?.(email) === false) return null;

		const existing = await this.findIdentity({
			[this.IdentityModel.identityField]: email,
		}, connection);

		if (existing) {
			throw new AuthIdentityExistsError(this.IdentityModel.identityField, email);
		}

		const user = new this.IdentityModel({
			name: profile.name || defaultNameForEmail(email),
			email,
			emailVerifiedAt: profile.emailVerifiedAt ?? null,
			avatarUrl: profile.avatarUrl ?? null,
		}, {
			db: connection,
		});

		await user.save();

		return user;
	}

	/**
	 * Backfills account-owned profile fields from a verified provider profile.
	 *
	 * Provider values are defaults only. Existing account values are preserved
	 * so a later user-selected avatar is not overwritten during provider login.
	 * The normal login save persists any backfilled values.
	 *
	 * @param user - Authenticated account receiving missing defaults.
	 * @param profile - Verified provider profile.
	 */
	private applyProviderProfileDefaults(
		user: TIdentity,
		profile: auth.AuthProviderProfile,
	): void {
		if (!user.avatarUrl && profile.avatarUrl) {
			user.avatarUrl = profile.avatarUrl;
		}
	}

	/**
	 * Stores the current authenticated user in request or fallback scope.
	 *
	 * @param user - User to expose as authenticated.
	 */
	private setAuthenticatedUser(user: TIdentity | null): void {
		if (this.requestContext?.active) {
			this.requestContext.set(AUTH_USER_CONTEXT_KEY, user);
			return;
		}

		const scope = this.#fallbackScope.getStore();
		if (scope) scope.user = user;
		else this.fallbackAuthenticatedUser = user;
	}

	/**
	 * Stores the authenticated token in request or fallback scope.
	 *
	 * @param token - Token record to expose for session management.
	 */
	private setAuthenticatedToken(token: AuthToken | null): void {
		if (this.requestContext?.active) {
			this.requestContext.set(AUTH_TOKEN_RECORD_CONTEXT_KEY, token);
			return;
		}

		const scope = this.#fallbackScope.getStore();
		if (scope) scope.token = token;
		else this.fallbackAuthenticatedToken = token;
	}

	/**
	 * Finds an identity by the configured identity field.
	 *
	 * @param input - Payload containing the configured identity value.
	 * @returns Matching identity, or null.
	 */
	private async findIdentity(input: Record<string, unknown>, connection = this.db.knex): Promise<TIdentity | null> {
		const identityField = this.IdentityModel.identityField;
		const identityValue = input[identityField];

		if (identityValue === undefined || identityValue === null) {
			return null;
		}

		return await this.IdentityModel
			.query(connection)
			.where(identityField, '=', identityValue)
			.first();
	}

	/**
	 * Checks whether password reset input belongs to the loaded user.
	 *
	 * @param input - Reset password payload.
	 * @param user - User loaded from the reset token.
	 * @returns True when the submitted identity is absent or matches the token user.
	 */
	private async passwordResetIdentityMatches(
		input: ResetPasswordInput,
		user: TIdentity,
	): Promise<boolean> {
		const identityField = this.IdentityModel.identityField;
		const inputIdentity = input[identityField];

		if (inputIdentity === undefined || inputIdentity === null || inputIdentity === '') {
			return true;
		}

		const inputUser = await this.IdentityModel.query()
			.where(identityField, inputIdentity).first();

		return inputUser?.get(this.IdentityModel.primaryKey) === user.get(this.IdentityModel.primaryKey);
	}

	/**
	 * Reads a user primary key as a non-empty string.
	 *
	 * @param user - User model to inspect.
	 * @returns Primary key string, or null when missing.
	 */
	private userPrimaryKey(user: TIdentity): string | null {
		const value = user.get(this.IdentityModel.primaryKey);

		return value === null || value === undefined || value === ''
			? null
			: String(value);
	}

	/**
	 * Reads the configured identity value from a user.
	 *
	 * @param user - User model to inspect.
	 * @returns Normalized identity value, or null when missing.
	 */
	private userIdentityValue(user: TIdentity): string | null {
		return normalizeIdentity(user.get(this.IdentityModel.identityField));
	}

	/**
	 * Reads the configured identity value from a payload.
	 *
	 * @param input - Payload to inspect.
	 * @returns Normalized identity value, or null when missing.
	 */
	private normalizedIdentity(input: Record<string, unknown>): string | null {
		return normalizeIdentity(input[this.IdentityModel.identityField]);
	}

	/**
	 * Calculates the default bearer token expiry.
	 *
	 * @param expiresInMs - Optional token lifetime override.
	 * @returns Absolute expiry time, or null for a non-expiring token.
	 */
	private defaultTokenExpiry(expiresInMs?: number | null): Date | null {
		const lifetime = expiresInMs === undefined
			? this.tokenLifetimeMs
			: expiresInMs;

		return lifetime === null
			? null
			: new Date(Date.now() + lifetime);
	}

	/**
	 * Calculates the default password reset token expiry.
	 *
	 * @param expiresInMs - Optional reset token lifetime override.
	 * @returns Absolute expiry time.
	 */
	private defaultPasswordResetTokenExpiry(expiresInMs?: number): Date {
		return new Date(Date.now() + (expiresInMs ?? this.passwordResetTokenLifetimeMs));
	}
}

/**
 * Normalizes an auth identity value for provider matching.
 *
 * @param value - Unknown identity value.
 * @returns Lowercase trimmed identity string, or null.
 */
function normalizeIdentity(value: unknown): string | null {
	if (typeof value !== 'string') return null;

	const normalized = value.trim().toLowerCase();

	return normalized || null;
}

/**
 * Builds a fallback display name from an email address.
 *
 * @param email - Normalized email address.
 * @returns Human-readable display name.
 */
function defaultNameForEmail(email: string): string {
	return email.replace(/@.+$/, '') || 'User';
}

/**
 * Provider driver with custom link behavior.
 *
 * Password uses this to link a password without first proving an existing
 * provider account.
 */
interface LinkableAuthProviderDriver<TIdentity extends UserIdentity = UserIdentity> extends auth.AuthProviderDriver<unknown, TIdentity> {
	/**
	 * Links this provider to an existing user.
	 *
	 * @param user - User receiving the provider.
	 * @param input - Provider-specific payload.
	 * @returns Saved provider row, or null when linking fails.
	 */
	link(
		user: TIdentity,
		input: unknown,
	): Promise<AuthProvider | null>;
}

/**
 * Checks whether a driver owns custom provider-link behavior.
 *
 * @param driver - Provider driver to inspect.
 * @returns True when a custom link method is available.
 */
function hasProviderLink<TIdentity extends UserIdentity>(
	driver: auth.AuthProviderDriver<unknown, TIdentity>,
): driver is LinkableAuthProviderDriver<TIdentity> {
	return typeof (driver as LinkableAuthProviderDriver<TIdentity>).link === 'function';
}
