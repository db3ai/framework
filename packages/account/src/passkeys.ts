import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser';
import type { AuthenticationResponseJSON, PasskeyCeremony, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@db3.ai/app/auth';

export type { PasskeySummary } from '@db3.ai/app/auth';

/** True when this browser can make and use passkeys. */
export function passkeysSupported(): boolean {
	return browserSupportsWebAuthn();
}

/**
 * Adds a passkey: asks the server for a prompt, lets the browser make the passkey (Face ID,
 * Touch ID, Windows Hello or a phone), then sends it back. The host owns both routes.
 *
 * @param start - Fetches `app.auth.passkeys.registrationOptions(user)` from your route.
 * @param finish - Posts `{ state, response }` to the route that calls `app.auth.passkeys.register`.
 * @returns What `finish` returned, or null when the person closed the prompt.
 * @example
 * await addPasskey(() => api('/account/passkeys/options', {}), body => api('/account/passkeys', body));
 */
export async function addPasskey<T>(start: () => Promise<PasskeyCeremony<PublicKeyCredentialCreationOptionsJSON>>, finish: (body: { state: string; response: RegistrationResponseJSON }) => Promise<T>): Promise<T | null> {
	const { options, state } = await start();
	let response: RegistrationResponseJSON;
	try { response = await startRegistration({ optionsJSON: options }); } catch (error) { return cancelled(error); }
	return finish({ state, response });
}

/**
 * Signs in with a passkey: the browser lists the passkeys it has for this site, the person
 * picks one, and `finish` sends the answer to the route that calls `app.auth.issueTokenForPasskey`.
 *
 * @returns What `finish` returned, or null when the person closed the prompt.
 * @example
 * await signInWithPasskey(() => api('/login/passkey/options', {}), body => api('/login/passkey', body));
 */
export async function signInWithPasskey<T>(start: () => Promise<PasskeyCeremony<PublicKeyCredentialRequestOptionsJSON>>, finish: (body: { state: string; response: AuthenticationResponseJSON }) => Promise<T>): Promise<T | null> {
	const { options, state } = await start();
	let response: AuthenticationResponseJSON;
	try { response = await startAuthentication({ optionsJSON: options }); } catch (error) { return cancelled(error); }
	return finish({ state, response });
}

/** A closed or timed-out prompt is not an error worth showing; anything else gets plain words. */
function cancelled(error: unknown): null {
	// WebAuthnError keeps the browser's own error name (NotAllowedError when closed or timed out).
	const name = (error as Error | undefined)?.name;
	if (name === 'NotAllowedError' || name === 'AbortError') return null;
	if (error instanceof WebAuthnError && error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') throw new Error('This device or password manager already has a passkey for your account.');
	throw new Error('Your browser could not use a passkey here. Try another browser or device.');
}
