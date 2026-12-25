# @db3.ai/app/auth

`@db3.ai/app/auth` provides account identities, pluggable sign-in, bearer
sessions, password hashing, recovery and two-factor sign-in. Registration
uses identity fill rules. `runWithUser` isolates authenticated callbacks.

Apps own routes, validation, credential transport, rate limits and UI. Auth
owns provider verification, credential storage and session issuance.

## Mental Model

An account and a login method are different things:

- `UserIdentity` is the account. It stores the stable application identity:
  name, email, email verification time, account avatar, and account timestamps.
- `AuthProvider` is one way to prove control of that account. A user may have a
  password provider, Google provider, and future providers at the same time.
- `AuthProviderDriver` verifies provider-specific proof and returns one
  normalized `AuthProviderProfile`.
- `Auth` connects verified profiles to accounts, manages provider links, and
  issues sessions.
- `AuthToken` stores hashed bearer tokens. The plaintext token is returned only
  when it is created.
- `PasswordResetToken` stores hashed, expiring, single-use reset tokens.
- `AuthTwoFactor` stores an account's authenticator-app secret (encrypted) and
  hashed recovery codes.

Each account can have many providers, sessions and reset proofs, and one
authenticator enrollment. Password sign-in uses the same provider contract.

## App Setup

Apps normally extend `UserIdentity` and pass the model to the framework app:

```ts
import { UserIdentity } from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';

export class User extends UserIdentity {
	static override table = 'users';

	static override fields(field: FieldBuilder) {
		return {
			...UserIdentity.fields(field),
			selectedWebsiteId: field.string({
				column: 'selected_website_id',
			}),
		};
	}
}
```

```ts
import { App } from '@db3.ai/app/server';
import auth from './config/auth.js';
import { User } from './models/User.js';

const app = new App({
	config: {
		auth,
	},
	auth: {
		identityModel: User,
	},
});
```

`app.auth` uses the application's database, config, identity model and request
context. Ordinary bearer checks reuse a verified account and session within
that context. Committed revocation refreshes later checks.

`UserIdentity.avatarUrl` is the account-owned avatar. An external provider can
supply its initial value. Later provider logins only backfill a missing account
avatar, so a user-selected avatar is not overwritten. The provider's latest
reported image remains available on its `AuthProvider.avatarUrl` row.

## Provider Configuration

Apps configure enabled providers under `auth.providers`. A provider entry can
be `true`, `false`, an options object, or a concrete custom driver instance.

```ts
import { GOOGLE_AUTH_PROVIDER, PASSWORD_AUTH_PROVIDER, type AuthProviderRegistry } from '@db3.ai/app/auth';
import { defineConfig, env } from '@db3.ai/app/config';
import type { User } from '../models/User.js';

const googleClientIds = [
	...env.array('GOOGLE_AUTH_CLIENT_IDS', []),
	env.string('GOOGLE_AUTH_CLIENT_ID'),
].filter((value): value is string => Boolean(value));

export default defineConfig({
	providers: {
		[PASSWORD_AUTH_PROVIDER]: {
			driver: PASSWORD_AUTH_PROVIDER,
		},
		[GOOGLE_AUTH_PROVIDER]: {
			driver: GOOGLE_AUTH_PROVIDER,
			enabled: googleClientIds.length > 0,
			clientIds: googleClientIds,
			hostedDomain: env.string('GOOGLE_AUTH_HOSTED_DOMAIN'),
		},
	},
} satisfies {
	providers: AuthProviderRegistry<User>;
});
```

The auth package reads config values; it does not impose environment variable
names. The names above are examples; choose names that fit your application.

## Password Provider

Enable the built-in password driver with:

```ts
[PASSWORD_AUTH_PROVIDER]: {
	driver: PASSWORD_AUTH_PROVIDER,
},
```

Register a password-backed account and issue its first bearer token:

```ts
const issued = await app.auth.registerWithPassword({
	name: 'Ada Lovelace',
	email: 'ada@example.com',
	password: submittedPassword,
});
```

Authenticate an existing password provider:

```ts
const issued = await app.auth.issueTokenForProvider(PASSWORD_AUTH_PROVIDER, {
	email: submittedEmail,
	password: submittedPassword,
});

if (!issued) {
	// Return the app's generic invalid-credentials response.
}
```

The password field hashes plaintext into `auth_providers.password` on
write and omits the hash from JSON.

Acknowledge recovery requests uniformly and resolve the account privately.
`createPasswordResetToken(user, options)` uses `expiresAt`, `expiresInMs`
or the one-hour `passwordResetTokenLifetimeMs` default. Use the same options
with `createPasswordResetTokenInTransaction(user, tx, options)` when sealing
delivery. It returns `null` if the account or address changed. Check
`isPasswordResetTokenUsable(user, token)` after commit.

`resetPassword` and `changePasswordProvider` atomically replace the password
and revoke sessions and outstanding proofs. Clear browser credentials on
success. `changePasswordAndCreateToken` can issue a replacement in the same
transaction for a verified current session. Use `setPasswordProvider` for setup.

### Failed-password suspension

Register `PasswordLoginAttempt` with the Auth models and migrations. The
table stores the normalized email, its SHA-256 lookup key, failure count
and `suspendedAt` for known and unknown identities. `createdAt` marks the
first attempt. `updatedAt` tracks sign-in and recovery, including refusals.
The digest keeps lookups exact across SQL collations. Legacy digest-only
rows regain their email on the next attempt and retain suspension state.

Password sign-in pauses for 15 minutes after 20 failures by default.
Verification after expiry starts a fresh count. Successful sign-in clears
consecutive failures. Only verified password recovery clears an active
suspension early, in the credential and session transaction. Google sign-in
remains available.

```ts
password: {
	driver: 'password',
	suspension: { maxFailedAttempts: 20, durationMs: 15 * 60 * 1000 }, // or suspension: false
},
```

Known and unknown identities receive the same `PasswordSuspendedError`.
For unknown addresses Auth runs the configured hasher before recording failure.
HTTP adapters can return `429 too_many_attempts` with the public message alone.
The public message is "Too many sign-in attempts. Try again later or use password recovery."

Only the error that first commits a suspension carries a `suspension` value:
`{ attemptId, suspensionId }`. Later blocked requests carry `null`. These opaque
identifiers exist equally for registered and unknown identities and are for
server-side work only; serialize the public code/message, not the whole error.
An application can enqueue one recovery-notice job after catching this transition.
The worker should find the attempt, confirm its `suspensionId` is still current,
resolve an exactly matching account and send that owner a secure link from
`Auth.createPasswordResetToken`. Never email unregistered submitted addresses.
Templates, queueing and delivery policy remain application-owned. A reset clears
the occurrence ID; a later suspension receives a new ID, so delayed jobs can be
discarded without confusing separate suspension periods.

Verification, failure counting and suspension share a per-identity SQL row lock.
Concurrent first attempts use a unique-key upsert, and each verifier sees committed
state before checking a password. Recovery takes the same lock. An attempt already
verified before a later suspension is ordered before it; a verifier waiting behind
the threshold-reaching failure cannot authenticate or clear the suspension.

Keep IP-based limits and explicit trusted-proxy configuration: suspension does not
prevent password spraying across many identities or intentional denial of password
sign-in for an email during the bounded cooldown. Records are retained without automatic deletion so operators
can inspect targeted emails and recent activity. This is current suspension state,
not a per-attempt event history: successful verification resets the counter before
suspension, and verified recovery clears suspension. Operational logs may supplement
investigations but do not replace this transactional state. A later manual cleanup
or retention job should exclude rows with an active `suspendedAt` value. An email
in this table is not proof of an account.

## Google Provider

The built-in Google driver accepts a Google Identity Services ID token. It
verifies the signature against Google's JWK set and validates the issuer,
every audience, any authorized party, expiry, subject and optional hosted
domain. It then
normalizes Google claims such as email, name, picture, locale, and Google `sub`.

### Google Cloud setup

1. Create or select a project in Google Cloud Console.
2. Configure the OAuth consent screen and branding.
3. Create an OAuth client with application type **Web application**.
4. Add every browser origin under **Authorized JavaScript origins**, including
   scheme and port for development, such as `http://localhost:5173`.
5. Put the web client id in `GOOGLE_AUTH_CLIENT_ID`. Use
   `GOOGLE_AUTH_CLIENT_IDS` as a comma-separated list while accepting multiple
   deployments or rotating client ids.
6. Optionally set `GOOGLE_AUTH_HOSTED_DOMAIN` to restrict authentication to one
   Google Workspace domain.
7. Load Google Identity Services in the browser, render its official button,
   and send the callback's `credential` ID token to the app's backend.

Useful Google guides:

- Setup and create a web client:
  <https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid>
- Render the official sign-in/sign-up button:
  <https://developers.google.com/identity/gsi/web/guides/display-button>
- Verify Google ID tokens on a backend:
  <https://developers.google.com/identity/gsi/web/guides/verify-google-id-token>

No Google client secret is required to verify a Google Sign-In ID token. OAuth
access and refresh tokens for Search Console, Analytics, Calendar, or other
Google APIs are a separate integration concern and should not be stored on the
authentication provider row.

Authenticate or create the account from a Google credential:

```ts
const issued = await app.auth.issueTokenForProvider(GOOGLE_AUTH_PROVIDER, {
	credential: request.body.credential,
});
```

The first verified use creates a user and Google provider row. Later uses find
the account through Google's stable `sub` claim. If an account already exists
with the same email but Google is not linked, auth throws
`AuthIdentityExistsError`; the app should ask the authenticated user to link
Google explicitly rather than automatically merging accounts by email.

For proof of a second existing account, use `issueTokenForLinkedProvider`.
It resolves an already linked subject and applies the usual authenticator
step. Set `expectedNonce` from the host's session-bound challenge to require
that value in the signed Google token.

### AI assistant prompt

```text
Use Google Identity Services in the browser. Pass its credential to
app.auth.issueTokenForProvider('google', input) with the configured client IDs.
Use the app's session response and rate limits. Require explicit proof to link
existing accounts. Keep API access and refresh tokens in their own integration.
```

## Provider Account Management

List linked login methods:

```ts
const providers = await app.auth.providersFor(user);
const summaries = providers.map(provider => provider.toSummary());
```

`toSummary()` is the settings-safe API projection. It excludes password hashes,
provider-owned identifiers, and raw provider profile metadata.

Link a verified provider to an already-authenticated account:

```ts
const provider = await app.auth.linkProvider(user, GOOGLE_AUTH_PROVIDER, {
	credential: googleCredential,
});
```

When that identity already signs in to another account, `linkProvider` throws
`AuthProviderLinkedError` with the verified subject's owning account ID. Use
it privately to start a merge flow. Ask the person to explicitly confirm
which account survives and authenticate both accounts again, including any
required authenticator step. Pass the resulting sessions to the service.
[Account-linking guidance](https://auth0.com/docs/manage-users/user-accounts/user-account-linking/link-user-accounts)

```ts
await app.auth.mergeUsers(String(source.user.id), destination.user, {
	sessions: {
		sourceToken: source.token,
		destinationToken: destination.token,
		maxAgeMs: 15 * 60_000,
	},
	moveData: async (trx, from, into) => {
		await trx('notebooks').where('owner_id', from).update({ owner_id: into });
	},
});
```

`mergeUsers` checks the owners and ages of both sessions in the transaction.
The destination keeps its identity, credentials and sessions. Auth transfers
eligible providers and deletes the source and its proofs. Move app-owned rows
and handle conflicts on the same transaction. A failed move rolls back the merge.
Trusted hosts may supply their own verification of both accounts.

Remove a provider by row id or provider name:

```ts
await app.auth.unlinkProvider(user, GOOGLE_AUTH_PROVIDER);
```

`unlinkProvider` throws `AuthLastProviderError` when removal would leave the
account with no login method. Concurrent removals share the account lock.
Use `addPasswordProvider(user, password)` to enable password sign-in for an
account without a password. It raises `AuthIdentityExistsError` if another
request added one first. Require a recently authenticated user at the
provider management routes.

To reserve application-owned addresses, provide `allowProviderRegistration`
in the Auth options. Auth calls it with the canonical email before creating
an account from an unlinked subject. Existing explicit links sign in by their
provider subject.

## Custom Providers

A custom provider implements `AuthProviderDriver` and translates its proof into
an `AuthProviderProfile`. Drivers verify proof only; they do not create users or
issue sessions.

```ts
import type { AuthProviderDriver, AuthProviderProfile } from '@db3.ai/app/auth';

export class ExampleAuthProvider implements AuthProviderDriver<{
	token: string;
}> {
	readonly provider = 'example';

	async verify(input: { token: string }): Promise<AuthProviderProfile | null> {
		const externalUser = await verifyExampleToken(input.token);

		if (!externalUser) return null;

		return {
			provider: this.provider,
			providerUserId: externalUser.id,
			email: externalUser.email,
			emailVerifiedAt: externalUser.emailVerified ? new Date() : null,
			name: externalUser.name,
			avatarUrl: externalUser.avatarUrl,
		};
	}
}
```

Register the concrete driver through `AuthOptions.providers` or the app's auth
provider config. Magic-link authentication can use the same normalized profile
contract, but token generation, email delivery, expiry, and single-use
redemption must be implemented as a dedicated first-party driver/service.

## Bearer Sessions

`issueTokenForProvider(...)` returns an `IssuedAuthToken` containing the
plaintext bearer token once. Persist only the hashed `AuthToken` record.

At an HTTP boundary, read the bearer value and authenticate it:

```ts
const user = await app.auth.authenticateToken(bearerToken);

if (!user) {
	// Return 401.
}
```

With the framework request context enabled, repeated authentication of the same
token during one request is memoized and `app.auth.user` is request-scoped.
Use `app.auth.requireUser()` only after the route has established authentication.

Browser apps can attach session metadata through `AuthTokenOptions` when issuing
a token:

```ts
const issued = await app.auth.issueTokenForProvider('password', credentials, {
	ipAddress: request.ip,
	userAgent: request.headers['user-agent'],
	location: requestLocation(request.headers),
});
```

The user agent fills `browser`, `operatingSystem` and `device`.
`requestLocation(headers)` reads Cloudflare's visitor-location headers
(`cf-ipcity`, `cf-region`, `cf-ipcountry`) into "Bristol, England, GB", or null;
no lookup service is called. `lastUsedAt` moves on each authenticated request.
`issued.newDevice` is true for a known account on a never-seen device: send a
sign-in alert. `issued.sessionId` names the session.

The raw user agent and token hash stay out of model JSON;
`AuthToken.toSessionData()` is the safe projection. It includes `label`
("Chrome (macOS)", from `sessionLabel`) and `location`. `@db3.ai/account`
renders these as a ready-made **Where you're logged in** table.

List and revoke active sessions through the authenticated account:

```ts
const sessions = await app.auth.tokensFor(user);
await app.auth.revokeToken(user, sessionId);
await app.auth.revokeCurrentToken();
await app.auth.revokeAllTokens(user);
```

Revocation sets `revokedAt`; the next bearer-token authentication rejects the
session before loading its user. `tokensFor(...)` excludes revoked and expired
sessions. The current authenticated token is available as `app.auth.token`
inside the request context so an app can mark the current browser session.

`revokeAllTokens(user)` implements **Log out all devices** for an authorized
account. It revokes all unrevoked tokens, including expired rows, and returns
the affected count. Rows stay available for audit. Revocation clears the
calling request's cached authentication. Requests and app-owned streams in
progress may finish. Later token authentication rejects the revoked sessions.
Clear browser credentials after the operation succeeds.

## Two-Factor Sign-In

Accounts may add an authenticator app (TOTP, RFC 6238). It needs the app
`security` key, and `AuthTwoFactor` in the model registry.

```ts
const { uri } = await app().auth.startTwoFactor(user, { issuer: 'My app' }); // show uri as a QR code
const recoveryCodes = await app().auth.confirmTwoFactor(user, code); // show once
```

Once confirmed, `issueTokenForPassword` and `issueTokenForProvider` throw
`TwoFactorRequiredError` instead of issuing a session. Send its `challenge` (sealed,
five minutes) to the client, then call `completeTwoFactor(challenge, code, options)`.
The challenge digest is consumed with the new session. An authenticator step
or recovery code works once. `twoFactorStatus` shows enrollment and unused
codes. `disableTwoFactor` and `regenerateRecoveryCodes` take a current code.
`TwoFactorLimitedError` reports the account-wide limit. Apply route rate limits.

## Passkeys

Configure `auth.passkeys` and include `AuthPasskey` in the schema. Use a
recent session to enroll. `issueTokenForPasskey` claims the assertion
and inserts the bearer session atomically.
[Shared passkey contract](https://github.com/db3ai/framework/blob/framework-v0.2.0/contracts/README.md#notes-passkeys)

## Passkeys

A passkey signs in with Face ID, Touch ID, Windows Hello, a device PIN or a phone, with no
password and no authenticator code. The private key stays in the person's password manager
(iCloud Keychain, Google Password Manager, 1Password and others), which copies it to their
other devices, so a new phone already has it. Only the public key is stored, in `AuthPasskey`
(table `auth_passkeys`). People can add several. Passkeys can't be phished, because each one
only works on the site it was made for.

Turn them on with the site's name and its own address. A passkey is bound to that domain, so
it doesn't work on another one. Add `AuthPasskey` to the model registry and the app `security`
key, which seals each prompt.

```ts
const app = new App({ config: { auth: { passkeys: { name: 'My app', origin: 'https://my.app' } } } });
```

Adding a passkey to a signed-in account takes two requests. Ask for a recent sign-in first,
because a passkey is a new way into the account:

```ts
// POST /account/passkeys/options
return app.auth.passkeys.registrationOptions(user); // { options, state }
// POST /account/passkeys  { state, response, name? }
return app.auth.passkeys.register(user, request.body); // { id, name, synced, createdAt, lastUsedAt }
```

Signing in also takes two requests, and needs no email, because the browser lists the passkeys
it has for the site:

```ts
// POST /login/passkey/options
return app.auth.passkeys.signInOptions(); // { options, state }
// POST /login/passkey  { state, response }
const issued = await app.auth.issueTokenForPasskey(request.body, { userAgent, ipAddress });
```

A passkey counts as both factors, because the device already checked who is holding it. So
`issueTokenForPasskey` never throws `TwoFactorRequiredError`, even with two-factor sign-in on.
It throws `PasskeyError` (with words you can show) for an unknown passkey, an expired prompt, a
prompt answered twice or an answer for another site. Each prompt's `state` is sealed with the
app key and works once within five minutes, so nothing is stored between the two requests.
Rate-limit the sign-in routes like password sign-in.

`passkeys.list(user)`, `passkeys.rename(user, id, name)` and `passkeys.remove(user, id)` manage
an account's passkeys and only touch the account's own. A removed passkey keeps its row,
marked `removedAt`, so replaying the prompt that made it can't add it back. A new passkey is named after its
password manager when it's a well-known one ("iCloud Keychain"), otherwise "Passkey".
`synced` says whether it reaches the person's other devices. `mergeUsers` moves passkeys to the
account that remains.

In the browser, `@db3.ai/account` runs both flows and renders the settings row:

```ts
import { addPasskey, signInWithPasskey, PasskeysSettings } from '@db3.ai/account';

await addPasskey(() => api('/account/passkeys/options', {}), body => api('/account/passkeys', body));
const signedIn = await signInWithPasskey(() => api('/login/passkey/options', {}), body => api('/login/passkey', body));
// null when the person closed the prompt
```

`<PasskeysSettings :passkeys="passkeys" @add="add" @rename="rename" @remove="remove" />` lists
them with Synced or This device only, when each was added and last used, and Rename and Remove.

Test passkey routes without a browser with `TestPasskey` from `@db3.ai/app/auth/test/passkey`,
a software passkey with a real key:

```ts
import { TestPasskey } from '@db3.ai/app/auth/test/passkey';

const device = new TestPasskey('https://my.app');
const added = await app.auth.passkeys.registrationOptions(user);
await app.auth.passkeys.register(user, { state: added.state, response: device.create(added.options) });
const prompt = await app.auth.passkeys.signInOptions();
const issued = await app.auth.issueTokenForPasskey({ state: prompt.state, response: device.get(prompt.options) });
```

## Security Responsibilities

The auth package validates credentials and tokens, but the application still
owns HTTP security controls:

- Rate-limit public sign-in, sign-up, provider, forgot-password, and reset routes.
  The password provider's per-identity suspension complements, and does not replace,
  these IP limits.
- Use generic invalid-credential and forgot-password responses to reduce account
  enumeration.
- Accept bearer tokens only over HTTPS in production.
- Configure Fastify `trustProxy` only for known reverse proxies before using
  request IPs as rate-limit keys.
- Use a shared rate-limit store when API traffic is handled by multiple processes.
- Let users inspect and revoke active bearer sessions, and revoke the current
  token during sign-out rather than only deleting browser storage.
- Keep provider client secrets and integration refresh tokens out of JSON,
  browser config, and `auth_providers.profile`.
- Require an authenticated user before linking or unlinking providers.
- Do not automatically link an external provider to an existing account solely
  because an email claim matches.

Applications can provide explicit route middleware with tools such as
`@fastify/rate-limit`; keep the concrete limits and store configuration in the
consuming application's server configuration.

Revocable bearer sessions do not prevent JavaScript from reading a token stored
in `localStorage`. Browser apps with an XSS-sensitive threat model should use a
Secure, `HttpOnly`, `SameSite` cookie transport and add CSRF protection for
state-changing requests. That transport is app-owned and is not automatically
selected by this HTTP-framework-agnostic package.

## Verification

The [password auth lab](./examples/runPasswordAuth.ts) exercises real SQL
registration, correct/incorrect sign-in, bearer authentication, password reset,
sequential reset-token reuse rejection and revocation. Copy it from the installed
package into `examples` and run `npx tsx examples/runPasswordAuth.ts` with a
dedicated test account allowed to create/drop `db3_app_test_*` databases.
It creates a unique database and removes it in `finally`; no email is sent and
no token is logged. It is not a public HTTP auth endpoint.

The lab verifies account-wide logout and automatic revocation after password
reset. The service's SQL regression tests additionally cover concurrent reset
redemption, transaction rollback and cross-account isolation. Concurrent
registration is a separate workflow. The website's Auth page includes the
exact lab test to copy into an independent application.

Run the auth package tests from the repository root:

```sh
npm run test:service --workspace packages/app -- auth
npm run check --workspace packages/app
```
