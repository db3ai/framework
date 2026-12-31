import { lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasswordResetToken } from '@db3.ai/app/auth';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import type { FastifyInstance } from 'fastify';
import { expect, it, vi } from 'vitest';
import { createApplication } from '../server/app';
import { recoveryQueue } from '../server/auth/recoveryDelivery';
import type { StarterConfig } from '../server/config';
import { createServer } from '../server/http/createServer';

type Account = { name: string; email: string; password: string };
type RecoveryCase = {
	owner: Account;
	peer: Account;
	replacementPassword: string;
	invalidPassword: string;
	unknownEmail: string;
	invalidEmail: string;
	acceptedRequest: { ok: true };
	untrustedOrigin: string;
	invalidProof: { message: string };
};

const contracts = process.env.DB3_CONTRACTS_DIR;
const origin = 'http://localhost:5173';
const route = '/api/password/reset';

it.skipIf(!contracts)('accepts account-neutral recovery requests, privately delivers a proof, and revokes only the recovered account’s sessions', async () => {
	const scenario = JSON.parse(await readFile(join(contracts!, 'fixtures/password-recovery.json'), 'utf8')) as RecoveryCase;
	const outbox = await mkdtemp(join(tmpdir(), 'db3-notes-outbox-'));
	const config: StarterConfig = {
		name: 'Notes recovery test', origin, production: false, port: 3001, host: '127.0.0.1',
		auth: { googleClientId: '' }, ai: { apiKey: '', model: 'fixture' },
		recoveryOutbox: outbox,
	};
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	try {
		database = await createGeneratedTestDatabase('starter_recovery');
		application = createApplication(config, { db: database.db });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		const auth = application.auth;
		const { user } = await auth.registerWithPassword(scenario.owner);
		await auth.registerWithPassword(scenario.peer);

		/** Signs in through the starter's cookie route and checks the selected outcome. */
		const login = async (account: Account, password = account.password, status = 200): Promise<string> => {
			const reply = await server!.inject({
				method: 'POST', url: '/api/login', headers: { origin }, payload: { email: account.email, password },
			});
			expect(reply.statusCode).toBe(status);
			if (status !== 200) return '';
			expect(reply.headers['set-cookie']).toBeTruthy();
			return String(reply.headers['set-cookie']).split(';')[0]!;
		};
		const firstSession = await login(scenario.owner);
		const secondSession = await login(scenario.owner);
		const peerSession = await login(scenario.peer);

		const expired = await auth.createPasswordResetToken(user, { expiresAt: new Date(Date.now() - 60_000) });
		const left = await deliverRequestedProof(server, application, outbox, scenario);
		const right = await auth.createPasswordResetToken(user);
		expect(await PasswordResetToken.query(database.db).where('tokenHash', left.token).first()).toBeNull();
		expect(await PasswordResetToken.query(database.db).where('tokenHash', PasswordResetToken.hashToken(left.token)).first()).toBeTruthy();
		/** Submits the actor's proof through the ordinary same-origin route. */
		const reset = (token: string, password: string, email?: string, source = origin) => server!.inject({
			method: 'POST', url: route, headers: { origin: source }, payload: { token, password, email },
		});
		/** Proves that an existing cookie can still read only its Notes data. */
		const stats = (cookie: string) => server!.inject({ url: '/api/notes/stats', headers: { cookie } });
		for (const reply of [
			await reset(expired.token, scenario.replacementPassword),
			await reset(left.token, scenario.replacementPassword, scenario.peer.email),
		]) {
			expect(reply.statusCode).toBe(400);
			expect(reply.json()).toEqual(scenario.invalidProof);
		}
		expect((await reset(left.token, scenario.invalidPassword)).statusCode).toBe(400);
		expect((await reset(left.token, scenario.replacementPassword, undefined, scenario.untrustedOrigin)).statusCode).toBe(403);
		for (const cookie of [firstSession, secondSession, peerSession]) expect((await stats(cookie)).statusCode).toBe(200);

		const leftEmail = scenario.owner.email.toUpperCase();
		const results = await Promise.all([
			reset(left.token, scenario.replacementPassword, leftEmail),
			reset(right.token, scenario.replacementPassword),
		]);
		expect(results.map(reply => reply.statusCode).sort()).toEqual([200, 400]);
		for (const reply of results) {
			expect(reply.headers['set-cookie']).toBeUndefined();
			expect(reply.headers['cache-control']).toBe('no-store');
			expect(reply.json()).toEqual(reply.statusCode === 200 ? { ok: true } : scenario.invalidProof);
		}
		for (const token of [left.token, right.token]) {
			const reply = await reset(token, scenario.replacementPassword);
			expect(reply.statusCode).toBe(400);
			expect(reply.json()).toEqual(scenario.invalidProof);
		}

		for (const cookie of [firstSession, secondSession]) expect((await stats(cookie)).statusCode).toBe(401);
		expect((await stats(peerSession)).statusCode).toBe(200);
		await login(scenario.owner, scenario.owner.password, 401);
		const recoveredSession = await login(scenario.owner, scenario.replacementPassword);
		expect((await stats(recoveredSession)).statusCode).toBe(200);
	} finally {
		try { await server?.close(); }
		finally {
			try { await application?.close(); }
			finally {
				try { await database?.destroy(); }
				finally {
					vi.unstubAllEnvs();
					await rm(outbox, { recursive: true, force: true });
				}
			}
		}
	}
});

/** Drives the ordinary request and worker routes against the shared private-delivery case. */
async function deliverRequestedProof(server: FastifyInstance, application: ReturnType<typeof createApplication>, outbox: string, scenario: RecoveryCase) {
	/** Posts through the same HTTP gate a browser uses. */
	const request = (email: string, source = origin) => server.inject({
		method: 'POST', url: '/api/password/forgot', headers: { origin: source }, payload: { email },
	});
	expect((await request(scenario.owner.email, scenario.untrustedOrigin)).statusCode).toBe(403);
	expect((await request(scenario.invalidEmail)).statusCode).toBe(400);
	const requests = await Promise.all([
		request(scenario.owner.email), request(`  ${scenario.owner.email.toUpperCase()}  `), request(scenario.unknownEmail),
	]);
	for (const reply of requests) {
		expect(reply.statusCode).toBe(202);
		expect(reply.json()).toEqual(scenario.acceptedRequest);
		expect(reply.headers['set-cookie']).toBeUndefined();
		expect(reply.headers['cache-control']).toBe('no-store');
	}
	expect(await readdir(outbox)).toHaveLength(0);
	const deliveries = [await application.queue.workNextJob(recoveryQueue), await application.queue.workNextJob(recoveryQueue)];
	expect(deliveries.map(result => result?.status)).toEqual(['succeeded', 'succeeded']);
	expect(await application.queue.workNextJob(recoveryQueue)).toBeNull();
	expect(deliveries.map(result => result?.job.payload.data.email).sort()).toEqual([scenario.owner.email, scenario.unknownEmail].sort());
	const files = await readdir(outbox);
	expect(files).toHaveLength(1);
	const messagePath = join(outbox, files[0]!);
	expect((await lstat(messagePath)).mode & 0o777).toBe(0o600);
	const proof = JSON.parse(await readFile(messagePath, 'utf8')) as { to: string; token: string; expiresAt: number };
	expect(proof.to).toBe(scenario.owner.email);
	expect(proof.expiresAt).toBeGreaterThan(Date.now());
	expect(typeof proof.token).toBe('string');
	for (const result of deliveries) expect(JSON.stringify(result?.job.payload.data)).not.toContain(proof.token);
	return proof;
}
