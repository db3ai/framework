import { ref } from 'vue';
import { api } from './api';
import { signInWithNotesPasskey } from './passkeys';

/** Owns account form inputs and exchanges an optional second proof for a Notes session. */
export function useNotesLogin() {
	const name = ref('');
	const email = ref('');
	const password = ref('');
	const challenge = ref('');
	const code = ref('');
	let passkeyAttempt: AbortController | undefined;

	/** Drops pending proof state when returning to a different account action. */
	function clearChallenge() {
		passkeyAttempt?.abort();
		challenge.value = '';
		code.value = '';
		password.value = '';
	}

	/**
	 * Submits the current account form and clears the entered secrets afterwards.
	 * @param registering - Whether to create a new account on credential entry.
	 * @returns Whether the server finished sign-in and issued a session.
	 */
	async function signIn(registering: boolean): Promise<boolean> {
		try {
			if (challenge.value) {
				await api('/login/two-factor', { challenge: challenge.value, code: code.value });
				clearChallenge();
				return true;
			}
			const credentials = { email: email.value, password: password.value };
			if (registering) {
				await api('/register', { ...credentials, name: name.value });
				return true;
			}
			const result = await api<{ twoFactor?: string }>('/login', credentials);
			challenge.value = result.twoFactor ?? '';
			return !challenge.value;
		} finally {
			password.value = '';
			code.value = '';
		}
	}

	/** Clears password entry and follows the browser's passkey sign-in flow. */
	async function signInWithPasskey(): Promise<boolean> {
		clearChallenge();
		const attempt = new AbortController();
		passkeyAttempt = attempt;
		try {
			await signInWithNotesPasskey(attempt.signal);
			return !attempt.signal.aborted;
		} catch (error) {
			if (attempt.signal.aborted) return false;
			throw error;
		} finally {
			if (passkeyAttempt === attempt) passkeyAttempt = undefined;
		}
	}

	return { name, email, password, challenge, code, clearChallenge, signIn, signInWithPasskey };
}
