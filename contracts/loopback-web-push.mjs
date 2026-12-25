import { startLoopbackProvider } from './loopback-provider.mjs';
import { fixture } from './web-push-fixture.mjs';

/** Builds the HTTPS Web Push fixture with the Notes-specific certificate setting. */
export async function startLoopbackPush(deliver) {
	const provider = await startLoopbackProvider(fixture.providerHost, 'Web Push', deliver);
	return { ...provider, env: { ...provider.env, DB3_NOTES_PUSH_CA_FILE: provider.ca } };
}
