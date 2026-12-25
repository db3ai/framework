import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import type { StarterConfig } from '../config';
import { requireLocalMailHost } from '../notificationMail';
import { RecoveryAdmission } from './RecoveryAdmission';
import { RecoveryMailDelivery } from './RecoveryMailDelivery';
import { createRecoveryMailer } from './recoveryMail';

const recoveryJob = 'notes.recovery-delivery';
export const recoveryQueue = 'notes-recovery';
type RecoveryJob = { email: string; receipt: string; provider?: string };

/** Canonicalizes an ordinary mailbox using the portable Notes request limits. */
export function recoveryAddress(input: unknown): string | undefined {
	if (typeof input !== 'string') return;
	const address = input.trim().toLowerCase();
	if (Buffer.byteLength(address) <= 255 && /^[^@\s]+@[^@\s.]+\.[^@\s]+$/u.test(address)) return address;
}

/** Commits the per-address cooldown and durable delivery together, before looking up the account. */
export async function queueRecoveryRequest(application: App, email: string, provider?: string): Promise<void> {
	const key = createHash('sha256').update(email).digest('hex');
	// A failed dispatch must leave the address eligible for another request and a racing request must see the committed cooldown.
	await application.db.transaction(async ({ knex }) => {
		await knex.raw('INSERT INTO notes_recovery_admissions (id) VALUES (?) ON DUPLICATE KEY UPDATE id=id', [key]);
		const accepted = await knex(RecoveryAdmission.table).where({ id: key })
			.whereRaw('(next_at IS NULL OR next_at <= CURRENT_TIMESTAMP(3))')
			.update({ next_at: knex.raw('CURRENT_TIMESTAMP(3) + INTERVAL 5 MINUTE') });
		if (!accepted) return;
		const receipt = randomUUID();
		if (provider) {
			await knex(RecoveryMailDelivery.table).insert({
				id: receipt, deadline_at: knex.raw('CURRENT_TIMESTAMP(3) + INTERVAL 1 HOUR'), settled: false,
			});
		}
		await application.queue.dispatch(recoveryJob, { email, receipt, ...(provider ? { provider } : {}) }, {
			queue: recoveryQueue,
			...(provider ? { retryUntilSeconds: 3600, backoff: { initialSeconds: 1, maxSeconds: 1, jitter: false } } : {}),
		});
	});
}

/** Installs the configured delivery handler on the same database queue that admitted each request. */
export async function registerRecoveryWorker(application: App, config: StarterConfig): Promise<void> {
	requireLocalMailHost(config);
	if (application.queue.driverName !== 'database' || config.recoveryOutbox && config.recoveryProvider) {
		throw new Error('Configure one Notes recovery transport on the database queue.');
	}
	const directory = config.recoveryOutbox && resolve(config.recoveryOutbox);
	if (directory) {
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const metadata = await lstat(directory);
		if (!metadata.isDirectory() || (metadata.mode & 0o077) !== 0) throw new Error('The Notes recovery outbox must be a private directory.');
	}
	const mail = config.recoveryProvider && createRecoveryMailer(application, config);
	application.queue.registerHandler<RecoveryJob>(recoveryJob, async job => {
		const { email, receipt, provider } = job.payload.data;
		if (email !== recoveryAddress(email) || !/^[0-9a-f-]{36}$/.test(receipt)) throw new Error('Invalid Notes recovery job.');
		try {
			await application.db.knex.raw('DELETE FROM notes_recovery_admissions WHERE next_at <= CURRENT_TIMESTAMP(3) ORDER BY next_at LIMIT 64');
			if (provider && mail && provider === config.recoveryProvider) await mail(email, receipt);
			else if (!provider && directory) await deliverRecovery(application, directory, email, receipt);
			else throw new Error('The Notes recovery transport for this job is unavailable.');
		} catch {
			throw new Error('The private Notes recovery delivery failed.');
		}
	});
}

/** Resolves an address in the worker and atomically exposes one private delivery per job. */
async function deliverRecovery(application: App, directory: string, email: string, receipt: string): Promise<void> {
	const destination = join(directory, `${receipt}.json`);
	const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') throw error;
		return undefined;
	});
	if (existing) return;
	const identity = await UserIdentity.query(application.db.knex).where('email', email).first();
	if (!identity || identity.email !== email) return;
	const proof = await application.auth.createPasswordResetToken(identity);
	const temporary = join(directory, `.${randomUUID()}.tmp`);
	try {
		await writeFile(temporary, JSON.stringify({ to: email, token: proof.token, expiresAt: proof.expiresAt.getTime() }), { mode: 0o600, flag: 'wx' });
		await link(temporary, destination).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'EEXIST') throw error;
		});
	} finally {
		await rm(temporary, { force: true });
	}
}
