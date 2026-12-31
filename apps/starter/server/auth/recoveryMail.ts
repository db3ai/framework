import type { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import { Mail, type MailMessage } from '@db3.ai/app/mail';
import type { StarterConfig } from '../config';
import { loopbackMailOptions } from '../notificationMail';
import { RecoveryMailDelivery } from './RecoveryMailDelivery';

type PreparedRecovery = { userId: string; token: string; message: MailMessage };

/** Configures one local mail provider and the stable encryption key used across worker processes. */
export function createRecoveryMailer(application: App, config: StarterConfig) {
	if (!config.appKey) throw new Error('The Notes recovery mail transport requires APP_KEY.');
	const options = loopbackMailOptions(config.recoveryProvider);
	const mail = new Mail(options);
	const encryption = application.security;
	const resetPage = application.url.to('/auth/recovery.html#reset');
	return send;

	/** Prepares one private, immutable request and discards the sealed payload after mail acceptance. */
	async function send(email: string, receipt: string): Promise<void> {
		const { knex } = application.db;
		await knex.raw('DELETE FROM notes_recovery_deliveries WHERE deadline_at<=CURRENT_TIMESTAMP(3) ORDER BY deadline_at LIMIT 64');
		const identity = await UserIdentity.query(knex).where('email', email).first();
		const context = { additionalAuthenticatedData: 'notes.recovery-mail/' + config.recoveryProvider + '/' + receipt };
		// A failed seal must roll back issuance. Concurrent attempts reuse the same committed proof.
		const prepared = await application.db.transaction(async transaction => {
			const delivery = await transaction.knex(RecoveryMailDelivery.table).where({ id: receipt, settled: false })
				.whereRaw('deadline_at > CURRENT_TIMESTAMP(3)').forUpdate().first(['sealed']) as { sealed: string | null } | undefined;
			if (!delivery) return undefined;
			if (!identity || identity.email !== email) {
				await transaction.knex(RecoveryMailDelivery.table).where('id', receipt).update({ sealed: null, settled: true });
				return undefined;
			}
			if (delivery.sealed) return encryption.decryptJson<PreparedRecovery>(delivery.sealed, context);
			const proof = await application.auth.createPasswordResetTokenInTransaction(identity, transaction);
			if (!proof) {
				await transaction.knex(RecoveryMailDelivery.table).where('id', receipt).update({ settled: true });
				return undefined;
			}
			const value: PreparedRecovery = {
				userId: String(proof.user.id), token: proof.token,
				message: { from: options.from, to: email, subject: 'Notes password recovery',
					text: `Open ${resetPage} and enter this one-time Notes password reset code:\n${proof.token}\n`,
					idempotencyKey: 'notes/recovery/' + receipt },
			};
			await transaction.knex(RecoveryMailDelivery.table).where('id', receipt).update({ sealed: encryption.encryptJson(value, context) });
			return value;
		});
		if (!prepared || !identity) return;
		if (prepared.userId === String(identity.id) && await application.auth.isPasswordResetTokenUsable(identity, prepared.token)) {
			await mail.send(prepared.message);
		}
		await knex(RecoveryMailDelivery.table).where('id', receipt).update({ sealed: null, settled: true });
	}
}
