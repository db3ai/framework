import { readFile } from 'node:fs/promises';
import { Billing, type CreditBalance } from '@db3.ai/app/billing';
import { defineCommand } from '@db3.ai/app/cli';
import { app } from '@db3.ai/app/server';
import { z } from 'zod';
import { notesStripeProvider } from './notesStripeProvider';

const reference = z.string().min(1).max(255);
const count = z.number().int().nonnegative().max(0xffffffff);
const instant = z.iso.datetime({ offset: true }).transform(value => new Date(value));
const input = z.object({
	op: z.enum(['balance', 'can-start', 'grant', 'hold', 'release', 'spend', 'spend-for-admission', 'settle', 'refund',
		'set-allowance', 'pause-allowance', 'resume-allowance', 'end-allowance', 'set-auto-top-up', 'auto-top-ups']),
	ownerId: reference.optional(),
	wallet: z.string().max(255).optional(),
	bucket: reference.optional(),
	key: reference.optional(),
	source: reference.optional(),
	credits: count.optional(),
	overdraw: z.boolean().optional(),
	total: count.optional(),
	pack: reference.nullable().optional(),
	costMinor: z.number().nonnegative().optional(),
	at: instant.optional(),
	expiresAt: instant.optional(),
	until: instant.optional(),
	allowance: z.object({
		credits: count.positive(),
		anchor: instant.optional(),
		firstPeriod: z.enum(['full', 'prorated']).optional(),
	}).strict().optional(),
}).strict();

/** Requires the operation's specific arguments after parsing the common command file. */
function required<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new Error(`Credit command requires ${name}.`);
	return value;
}

/** Projects the wallet balance and includes the allowance when credits are available from it. */
function prepaid(balance: CreditBalance) {
	const { available, monthly, extra, held, owed } = balance;
	return { available, ...(monthly ? { monthly } : {}), extra, held, owed };
}

/** Applies one trusted operator command using the framework's actual wallet service. */
export const creditCommand = defineCommand({
	name: 'notes:credits',
	description: 'Apply a Notes wallet operation from a JSON file.',
	parameters: [{ name: 'file', required: true }],
	/** Validates the explicit operation and delegates to the same wallet used by agents. */
	async handle(parameters) {
		const op = input.parse(JSON.parse(await readFile(required(parameters.file, 'file'), 'utf8')));
		const credits = new Billing({ config: app().billing.config, now: () => op.at ?? new Date(), provider: await notesStripeProvider() }).credits;
		if (op.op === 'auto-top-ups') return credits.autoTopUps(required(op.ownerId, 'ownerId'));
		if (op.op === 'release' || op.op === 'refund') {
			const key = required(op.key, 'key');
			if (op.op === 'release') await credits.release(key);
			else await credits.refund(key);
			return { ok: true } as const;
		}
		const ref = { ownerId: required(op.ownerId, 'ownerId'), wallet: op.wallet, bucket: required(op.bucket, 'bucket') };
		if (op.op === 'balance') return prepaid(await credits.balance(ref));
		if (op.op === 'can-start') return { allowed: await credits.canStart(ref) };
		switch (op.op) {
			case 'set-auto-top-up':
				await credits.setAutoTopUp({ ...ref, pack: required(op.pack, 'pack') });
				return { ok: true } as const;
			case 'set-allowance':
				await credits.setAllowance({ ...ref, allowance: required(op.allowance, 'allowance') });
				return { ok: true } as const;
			case 'pause-allowance':
				await credits.pauseAllowance(ref);
				return { ok: true } as const;
			case 'resume-allowance':
				await credits.resumeAllowance(ref);
				return { ok: true } as const;
			case 'end-allowance':
				await credits.setAllowance({ ...ref, allowance: null });
				return { ok: true } as const;
		}
		const key = required(op.key, 'key');
		switch (op.op) {
			case 'grant':
				await credits.grant({ ...ref, key, source: required(op.source, 'source'),
					credits: required(op.credits, 'credits'), expiresAt: op.expiresAt });
				return { ok: true } as const;
			case 'hold':
				return prepaid(await credits.hold({ ...ref, key, credits: required(op.credits, 'credits'), until: required(op.until, 'until') }));
			case 'spend':
				return prepaid(await credits.spend({ ...ref, key, source: required(op.source, 'source'),
					credits: required(op.credits, 'credits'), overdraw: op.overdraw }));
			case 'spend-for-admission':
				return prepaid(await credits.spendForAdmission({ ...ref, key, source: required(op.source, 'source'),
					credits: required(op.credits, 'credits') }));
			case 'settle': {
				if ((op.total === undefined) === (op.costMinor === undefined)) throw new Error('Credit settlement requires total or costMinor.');
				const total = count.parse(op.total ?? credits.forCost(ref.bucket, required(op.costMinor, 'costMinor')));
				const result = await credits.settle({ ...ref, key, source: required(op.source, 'source'), total });
				return { spent: result.spent, balance: prepaid(result.balance) };
			}
		}
	},
});
