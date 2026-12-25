import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { expect, it, vi } from 'vitest';
import { createApplication } from '../server/app';
import type { StarterConfig } from '../server/config';
import { createServer } from '../server/http/createServer';
import { sessionCookie } from '../server/http/session';
import type { FastifyInstance } from 'fastify';

type Account = { name: string; email: string; password: string };
type Case = {
	provider: string; owner: Account; peer: Account; newPassword: string; foreignOrigin: string; absentProof: string; staleMinutes: number;
	proofs: Record<string, { subject: string; email: string }>;
	responses: Record<'conflict' | 'last' | 'stale' | 'missing', { message: string }>;
};
type Provider = { id: string; provider: string; email: string | null; label: string | null; avatarUrl: string | null };

const contracts = process.env.DB3_CONTRACTS_DIR;
const origin = 'http://localhost:5173';
const providers = '/api/auth/providers';

it.skipIf(!contracts)('keeps provider subjects and sign-in methods owned through the Notes account routes', async () => {
	const scenario = JSON.parse(await readFile(join(contracts!, 'fixtures/notes-providers.json'), 'utf8')) as Case;
	const reservedEmail = 'reserved-admin@example.test';
	scenario.proofs['reserved-admin-proof'] = { subject: 'claimed-reserved-subject', email: reservedEmail.toUpperCase() };
	const config: StarterConfig = {
		name: 'Notes provider contract', origin, port: 3001, host: '127.0.0.1', production: false,
		appsAdminEmail: reservedEmail,
		auth: { googleClientId: '' }, ai: { apiKey: '', model: 'fixture' },
	};
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	try {
		database = await createGeneratedTestDatabase('notes_provider_contract');
		application = createApplication(config, { db: database.db, auth: { providers: { [scenario.provider]: {
			provider: scenario.provider,
			/** Simulates external verification while the app owns all persistence and session logic. */
			async verify(input: unknown) {
				const value = (input as { credential?: string }).credential;
				const verified = value && Object.hasOwn(scenario.proofs, value) ? scenario.proofs[value] : undefined;
				return verified ? { provider: scenario.provider, providerUserId: verified.subject, email: verified.email } : null;
			},
		} } } });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		const reserved = await server.inject({
			method: 'POST', url: `/api/auth/sign-in/${scenario.provider}`, headers: { origin },
			payload: { credential: 'reserved-admin-proof' },
		});
		expect(reserved.statusCode).toBe(401);
		expect(reserved.headers['set-cookie']).toBeUndefined();
		expect(await database.db('users').where({ email: reservedEmail }).first()).toBeUndefined();
		const owner = await application.auth.registerWithPassword(scenario.owner);
		const peer = await application.auth.registerWithPassword(scenario.peer);
		await database.db('auth_tokens').where({ id: owner.sessionId }).update({ created_at: new Date(Date.now() - scenario.staleMinutes * 60_000) });
		await verifyProviderRoutes(server, scenario, `${sessionCookie}=${owner.token}`, `${sessionCookie}=${peer.token}`);
	} finally {
		try { await server?.close(); }
		finally {
			try { await application?.close(); }
			finally {
				try { await database?.destroy(); }
				finally { vi.unstubAllEnvs(); }
			}
		}
	}
}, 90_000);

/** Drives provider ownership, compatibility and last-method races through normal Notes routes. */
async function verifyProviderRoutes(server: FastifyInstance, scenario: Case, stale: string, peer: string): Promise<void> {
	const external = `${providers}/${scenario.provider}`;
	const signIn = `/api/auth/sign-in/${scenario.provider}`;
	/** Calls the local app through its ordinary origin and cookie gates. */
	const call = (method: 'POST' | 'DELETE' | 'GET', url: string, status: number, cookie?: string, payload?: Record<string, string>, source = origin) =>
		server.inject({ method, url, headers: { origin: source, ...(cookie ? { cookie } : {}) }, payload }).then(reply => {
			expect(reply.statusCode, `${method} ${url}`).toBe(status);
			expect(reply.headers['cache-control']).toBe('no-store');
			return reply;
		});
	/** Extracts the opaque cookie set by successful sign-in. */
	const session = (reply: Awaited<ReturnType<typeof call>>) => String(reply.headers['set-cookie']).split(';')[0]!;
	/** Reads only the signed-in account's provider summaries. */
	const list = async (cookie: string): Promise<Provider[]> => (await call('GET', providers, 200, cookie)).json().providers;
	/** Submits only the opaque provider credential. */
	const proof = (credential: string) => ({ credential });
	const ownerProof = proof('owner-proof');
	await call('GET', providers, 401);
	const conflict = await call('POST', signIn, 409, undefined, ownerProof);
	expect(conflict.json()).toEqual(scenario.responses.conflict);
	expect(conflict.headers['set-cookie']).toBeUndefined();
	expect(await list(stale)).toHaveLength(1);
	expect((await call('POST', external, 401, stale, ownerProof)).json()).toEqual(scenario.responses.stale);
	const owner = session(await call('POST', '/api/login', 200, undefined, { email: scenario.owner.email, password: scenario.owner.password }));
	await call('POST', external, 403, owner, ownerProof, scenario.foreignOrigin);
	await call('POST', external, 401, owner, proof(scenario.absentProof));
	const first = (await call('POST', external, 200, owner, ownerProof)).json().provider as Provider;
	expect(first).toEqual({ id: expect.any(String), provider: scenario.provider, email: scenario.owner.email, label: `${scenario.provider}: ${scenario.owner.email}`, avatarUrl: null });
	expect((await call('POST', external, 200, owner, ownerProof)).json().provider).toEqual(first);
	expect((await call('POST', external, 409, peer, ownerProof)).json()).toEqual(scenario.responses.conflict);
	expect((await call('POST', external, 409, owner, proof('second-subject-proof'))).json()).toEqual(scenario.responses.conflict);
	expect((await call('DELETE', `${providers}/${first.id}`, 404, peer)).json()).toEqual(scenario.responses.missing);
	await call('POST', signIn, 409, undefined, proof('colliding-email-proof'));
	const updated = session(await call('POST', signIn, 200, undefined, proof('updated-proof')));
	expect(await list(updated)).toEqual([
		{ ...first, email: scenario.peer.email, label: `${scenario.provider}: ${scenario.peer.email}` },
		expect.objectContaining({ provider: 'password', email: scenario.owner.email }),
	]);
	await call('DELETE', `${providers}/${first.id}`, 200, owner);
	await call('POST', signIn, 409, undefined, ownerProof);
	const restored = (await call('POST', external, 200, owner, ownerProof)).json().provider as Provider;
	const removals = await Promise.all(['password', restored.id].map(id => server.inject({
		method: 'DELETE', url: `${providers}/${id}`, headers: { origin, cookie: owner },
	})));
	expect(removals.map(reply => reply.statusCode).sort()).toEqual([200, 409]);
	expect(removals.find(reply => reply.statusCode === 409)!.json()).toEqual(scenario.responses.last);
	expect(await list(owner)).toHaveLength(1);
	const established = await Promise.all([0, 1].map(async () => session(await call('POST', signIn, 200, undefined, proof('new-subject-proof')))));
	const settings = await list(established[0]!);
	expect(settings).toHaveLength(1);
	expect(await list(established[1]!)).toEqual(settings);
	const incoming = established[0]!;
	expect((await call('DELETE', `${providers}/${settings[0]!.id}`, 409, incoming)).json()).toEqual(scenario.responses.last);
	await call('POST', `${providers}/password`, 200, incoming, { password: scenario.newPassword });
	await call('POST', `${providers}/password`, 409, incoming, { password: scenario.owner.password });
	await call('POST', '/api/login', 200, undefined, { email: scenario.proofs['new-subject-proof']!.email, password: scenario.newPassword });
}
