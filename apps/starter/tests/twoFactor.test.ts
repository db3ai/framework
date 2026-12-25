import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { totpCode, totpStep } from '@db3.ai/app/auth';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Security } from '@db3.ai/app/security';
import type { FastifyInstance } from 'fastify';
import { expect, it, vi } from 'vitest';
import { createApplication } from '../server/app';
import type { StarterConfig } from '../server/config';
import { createServer } from '../server/http/createServer';
import { sessionCookie } from '../server/http/session';

type Contract = {
	account: { name: string; email: string; password: string };
	provider: { name: string; credential: string; subject: string };
	replacementPassword: string;
	foreignOrigin: string;
	wrongCode: string;
	recoveryCodes: number;
	maxFailedAttempts: number;
	messages: { expired: string; limited: string };
};

const contracts = process.env.DB3_CONTRACTS_DIR;
const origin = 'http://localhost:5173';
const settings = '/api/account/two-factor';
const completion = '/api/login/two-factor';

it.skipIf(!contracts)('requires and consumes authenticator proof through both Notes sign-in routes', async () => {
	const scenario = JSON.parse(await readFile(join(contracts!, 'fixtures/two-factor-v1.json'), 'utf8')) as Contract;
	const config: StarterConfig = {
		name: 'Two-factor Notes test', production: false, origin, host: '127.0.0.1', port: 3001,
		appKey: Security.generateKey(), auth: { googleClientId: '' }, ai: { apiKey: '', model: 'fixture' },
	};
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	let database: GeneratedTestDatabase | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	try {
		database = await createGeneratedTestDatabase('starter_two_factor');
		application = createApplication(config, { db: database.db, auth: { providers: { [scenario.provider.name]: {
			provider: scenario.provider.name,
			/** Simulates only external proof verification. */
			async verify(input: unknown) {
				return (input as { credential?: string }).credential === scenario.provider.credential
					? { provider: scenario.provider.name, providerUserId: scenario.provider.subject, email: scenario.account.email }
					: null;
			},
		} } } });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		const { user, token, sessionId } = await application.auth.registerWithPassword(scenario.account);
		await database.db('auth_tokens').where('id', sessionId).update({ created_at: new Date(Date.now() - 16 * 60_000) });
		const auth = application.auth;
		/** Issues the same private proof consumed by the password-reset route. */
		const recoveryProof = async () => (await auth.createPasswordResetToken(user)).token;
		await verifyNotesFactor(server, scenario, `${sessionCookie}=${token}`, recoveryProof);
		const stored = await database.db('auth_two_factor').where({ user_id: user.id }).first();
		const privateCodes = (typeof stored.recovery_codes === 'string' ? JSON.parse(stored.recovery_codes) : stored.recovery_codes) as string[];
		expect(privateCodes).toHaveLength(scenario.recoveryCodes);
		expect(privateCodes.every(value => /^[a-f0-9]{64}$/.test(value))).toBe(true);
		expect(stored.secret).toMatch(/^security:1:aes-256-gcm:/);
	} finally {
		try { await server?.close(); }
		finally {
			try { await application?.close(); }
			finally { try { await database?.destroy(); } finally { vi.unstubAllEnvs(); } }
		}
	}
}, 90_000);

/** Drives the shared authenticator, session and recovery case through the real HTTP routes. */
async function verifyNotesFactor(server: FastifyInstance, fixture: Contract, stale: string, recoveryProof: () => Promise<string>): Promise<void> {
	/** Dispatches an owned Notes request using the supplied origin and cookie. */
	const raw = (method: 'POST' | 'GET' | 'DELETE', url: string, cookie?: string, payload?: Record<string, unknown>, source = origin) =>
		server.inject({ method, url, headers: { origin: source, ...(cookie ? { cookie } : {}) }, payload });
	/** Checks route status and private cache policy before using its body. */
	const call = async (method: 'POST' | 'GET' | 'DELETE', url: string, status: number, cookie?: string, payload?: Record<string, unknown>, source?: string) => {
		const reply = await raw(method, url, cookie, payload, source);
		expect(reply.statusCode, `${method} ${url}`).toBe(status);
		expect(reply.headers['cache-control']).toBe('no-store');
		return reply;
	};
	/** Extracts the cookie produced only after successful sign-in. */
	const cookie = (reply: Awaited<ReturnType<typeof raw>>) => {
		expect(reply.headers['set-cookie']).toContain('HttpOnly');
		return String(reply.headers['set-cookie']).split(';')[0]!;
	};
	const providerLogin = `/api/auth/sign-in/${fixture.provider.name}`;
	const password = { email: fixture.account.email, password: fixture.account.password };
	const replacement = { ...password, password: fixture.replacementPassword };
	const external = { credential: fixture.provider.credential };
	/** Reads a protected sign-in response without obtaining a bearer session. */
	const pending = async (url: string, payload: Record<string, string>) => {
		const reply = await call('POST', url, 200, undefined, payload);
		expect(reply.headers['set-cookie']).toBeUndefined();
		const challenge = reply.json().twoFactor as string;
		expect(challenge).toMatch(/^security:1:aes-256-gcm:/);
		return challenge;
	};
	/** Starts authenticator setup using the current account's cookie. */
	const enroll = async (session: string): Promise<string> => {
		const setup = (await call('POST', `${settings}/start`, 200, session)).json();
		expect(setup.uri).toBe(totpURI(setup.secret, fixture.account.email));
		return setup.secret;
	};
	await call('GET', settings, 401);
	await call('POST', `${settings}/start`, 401, stale);
	const owner = cookie(await call('POST', '/api/login', 200, undefined, password));
	await call('POST', `${settings}/start`, 403, owner, undefined, fixture.foreignOrigin);
	await call('POST', `/api/auth/providers/${fixture.provider.name}`, 200, owner, external);
	const seed = await enroll(owner);
	expect((await call('GET', settings, 200, owner)).json()).toEqual({ enabled: false, recoveryCodesLeft: 0 });
	cookie(await call('POST', '/api/login', 200, undefined, password));
	await call('POST', `${settings}/confirm`, 400, owner, { code: fixture.wrongCode });
	const setupCode = totpCode(seed, totpStep());
	const confirmation = await Promise.all([0, 1].map(() => raw('POST', `${settings}/confirm`, owner, { code: setupCode })));
	expect(confirmation.map(reply => reply.statusCode).sort()).toEqual([200, 400]);
	const initial = confirmation.find(reply => reply.statusCode === 200)!.json().recoveryCodes as string[];
	assertCodes(initial, fixture.recoveryCodes);
	await call('POST', `${settings}/start`, 409, owner);
	const first = await pending('/api/login', password);
	const second = await pending(providerLogin, external);
	const authenticator = totpCode(seed, totpStep() + 1);
	const redemptions = await Promise.all([0, 1].map(() => raw('POST', completion, undefined, { challenge: first, code: authenticator })));
	expect(redemptions.map(reply => reply.statusCode).sort()).toEqual([200, 401]);
	const confirmed = cookie(redemptions.find(reply => reply.statusCode === 200)!);
	expect(redemptions.find(reply => reply.statusCode === 401)!.json().message).toBe(fixture.messages.expired);
	await call('GET', '/api/notes/stats', 200, confirmed);
	await call('POST', completion, 401, undefined, { challenge: second, code: authenticator });
	const third = await pending('/api/login', password);
	const code = initial[0]!.toUpperCase().replaceAll('-', ' ');
	const competing = await Promise.all([second, third].map(challenge => raw('POST', completion, undefined, { challenge, code })));
	expect(competing.map(reply => reply.statusCode).sort()).toEqual([200, 401]);
	expect((await call('GET', settings, 200, confirmed)).json()).toEqual({ enabled: true, recoveryCodesLeft: fixture.recoveryCodes - 1 });
	const replacementCodes = (await call('POST', `${settings}/recovery-codes`, 200, confirmed, { code: initial[1]! })).json().recoveryCodes as string[];
	assertCodes(replacementCodes, fixture.recoveryCodes);
	await call('POST', `${settings}/disable`, 400, owner, { code: initial[2]! });
	const pendingUnlink = await pending(providerLogin, external);
	const providerPath = `/api/auth/providers/${fixture.provider.name}`;
	await call('DELETE', providerPath, 200, confirmed);
	const unlinked = await call('POST', completion, 401, undefined, { challenge: pendingUnlink, code: replacementCodes[0]! });
	expect(unlinked.json().message).toBe(fixture.messages.expired);
	await call('POST', providerPath, 200, confirmed, external);
	const pendingReset = await pending('/api/login', password);
	await call('POST', '/api/password/reset', 200, undefined, { token: await recoveryProof(), password: replacement.password });
	const expired = await call('POST', completion, 401, undefined, { challenge: pendingReset, code: replacementCodes[0]! });
	expect(expired.json().message).toBe(fixture.messages.expired);
	await call('GET', settings, 401, confirmed);
	const afterReset = await pending('/api/login', replacement);
	const authenticated = cookie(await call('POST', completion, 200, undefined, { challenge: afterReset, code: replacementCodes[0]! }));
	const pendingDisable = await pending(providerLogin, external);
	await call('POST', `${settings}/disable`, 200, authenticated, { code: replacementCodes[1]! });
	const disabled = await call('POST', completion, 401, undefined, { challenge: pendingDisable, code: replacementCodes[2]! });
	expect(disabled.json().message).toBe(fixture.messages.expired);
	const fresh = cookie(await call('POST', '/api/login', 200, undefined, replacement));
	const activeSeed = await enroll(fresh);
	const activeCodes = (await call('POST', `${settings}/confirm`, 200, fresh, { code: totpCode(activeSeed, totpStep()) })).json().recoveryCodes as string[];
	const guess = await pending('/api/login', replacement);
	for (let attempt = 0; attempt < fixture.maxFailedAttempts; attempt++) {
		await call('POST', completion, 401, undefined, { challenge: guess, code: fixture.wrongCode });
	}
	const newChallenge = await pending(providerLogin, external);
	const blocked = await call('POST', completion, 429, undefined, { challenge: newChallenge, code: activeCodes[0]! });
	expect(blocked.json().message).toBe(fixture.messages.limited);
}

/** Produces the expected scanner URL for the test account. */
function totpURI(secret: string, email: string): string {
	return `otpauth://totp/${encodeURIComponent(`db3 Notes:${email}`)}?secret=${secret}&issuer=db3%20Notes&algorithm=SHA1&digits=6&period=30`;
}

/** Checks that all ten recovery codes have distinct 80-bit encodings. */
function assertCodes(codes: string[], count: number): void {
	expect(codes).toHaveLength(count);
	expect(new Set(codes).size).toBe(count);
	expect(codes.every(value => /^[a-z2-7]{4}(?:-[a-z2-7]{4}){3}$/.test(value))).toBe(true);
}
