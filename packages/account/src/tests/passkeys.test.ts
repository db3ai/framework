import { afterEach, describe, expect, it, vi } from 'vitest';

const browser = vi.hoisted(() => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));
vi.mock('@simplewebauthn/browser', async original => ({ ...(await original<typeof import('@simplewebauthn/browser')>()), ...browser }));
const { addPasskey, signInWithPasskey } = await import('../passkeys');
const { WebAuthnError } = await import('@simplewebauthn/browser');

const prompt = { options: { challenge: 'c' } as never, state: 'sealed' };

describe('passkey flows', () => {
	afterEach(() => vi.clearAllMocks());

	it('sends the state back unchanged with the browser\'s answer', async () => {
		browser.startRegistration.mockResolvedValue({ id: 'new' });
		const finish = vi.fn().mockResolvedValue('saved');
		expect(await addPasskey(async () => prompt, finish)).toBe('saved');
		expect(browser.startRegistration).toHaveBeenCalledWith({ optionsJSON: prompt.options });
		expect(finish).toHaveBeenCalledWith({ state: 'sealed', response: { id: 'new' } });
	});

	it('treats a closed prompt as nothing happening', async () => {
		browser.startAuthentication.mockRejectedValue(Object.assign(new Error('closed'), { name: 'NotAllowedError' }));
		const finish = vi.fn();
		expect(await signInWithPasskey(async () => prompt, finish)).toBeNull();
		expect(finish).not.toHaveBeenCalled();
	});

	it('explains a passkey that already exists in plain words', async () => {
		browser.startRegistration.mockRejectedValue(new WebAuthnError({ message: 'x', code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED', cause: Object.assign(new Error('x'), { name: 'InvalidStateError' }) }));
		await expect(addPasskey(async () => prompt, vi.fn())).rejects.toThrow(/already has a passkey/);
	});
});
