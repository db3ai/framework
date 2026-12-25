import { createHash, timingSafeEqual } from 'node:crypto';
import type { AuthTwoFactor } from './AuthTwoFactor';
import { hashRecoveryCode, matchTotp } from './totp';

export const factorWindowMs = 5 * 60 * 1000;
export const pendingFactorLimit = 32;
const factorAttempts = 10;

/** An accepted first-factor challenge binds a random value to a particular account and expiry. */
export interface FactorChallenge { userId: string; nonce: string; expiresAt: number }

/** Private authenticator state retained behind the existing encrypted field. */
export interface FactorSecret {
	key: string;
	pending?: { hash: string; expiresAt: number }[];
	failures?: number;
	failureUntil?: number;
}

/** Hashes a random challenge nonce for the persisted one-time challenge ledger. */
export function factorDigest(nonce: string): string {
	return createHash('sha256').update(nonce).digest('hex');
}

/** Applies a fresh code or one recovery digest under an account lock and tracks failed proof. */
export function useFactorCode(row: AuthTwoFactor, code: string, now: number): 'invalid' | 'limited' | null {
	const state = row.secret!;
	if ((state.failureUntil ?? 0) > now && (state.failures ?? 0) >= factorAttempts) return 'limited';
	const step = matchTotp(state.key, code, { after: row.lastStep, now });
	const given = Buffer.from(hashRecoveryCode(code), 'hex');
	const codes = row.recoveryCodes ?? [];
	const matches = codes.map(stored => {
		const bytes = Buffer.from(stored, 'hex');
		return bytes.length === given.length && timingSafeEqual(bytes, given);
	});
	if (step !== null) row.lastStep = step;
	else if (row.confirmedAt && matches.includes(true)) row.recoveryCodes = codes.filter((_, index) => !matches[index]);
	else {
		const currentWindow = (state.failureUntil ?? 0) > now;
		row.secret = {
			...state,
			failures: currentWindow ? (state.failures ?? 0) + 1 : 1,
			failureUntil: currentWindow ? state.failureUntil : now + factorWindowMs,
		};
		return 'invalid';
	}
	row.secret = { ...state, failures: 0, failureUntil: 0 };
	return null;
}
