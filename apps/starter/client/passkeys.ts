import { api } from './api';

interface Ceremony<Options> {
	options: Options;
	state: string;
}

/** Checks the browser's WebAuthn JSON support before offering a passkey action. */
export function supportsPasskeys(): boolean {
	return typeof PublicKeyCredential !== 'undefined'
		&& typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function'
		&& typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function'
		&& typeof PublicKeyCredential.prototype.toJSON === 'function';
}

/** Signs into Notes with a discoverable credential chosen by the browser. */
export async function signInWithNotesPasskey(signal: AbortSignal): Promise<void> {
	const { options, state } = await api<Ceremony<PublicKeyCredentialRequestOptionsJSON>>('/login/passkey/options', {});
	signal.throwIfAborted();
	const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
	const credential = await navigator.credentials.get({ publicKey, signal });
	signal.throwIfAborted();
	await api('/login/passkey', { state, response: credentialResponse(credential) });
}

/** Adds a credential from the browser's own authenticator to the current Notes account. */
export async function addNotesPasskey(signal: AbortSignal): Promise<void> {
	const { options, state } = await api<Ceremony<PublicKeyCredentialCreationOptionsJSON>>('/account/passkeys/options', {});
	signal.throwIfAborted();
	const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
	const credential = await navigator.credentials.create({ publicKey, signal });
	signal.throwIfAborted();
	await api('/account/passkeys', { state, response: credentialResponse(credential) });
}

/** Serializes the public authenticator response using its standard WebAuthn shape. */
function credentialResponse(credential: Credential | null) {
	if (!(credential instanceof PublicKeyCredential)) throw new Error('No passkey was selected.');
	return credential.toJSON();
}
