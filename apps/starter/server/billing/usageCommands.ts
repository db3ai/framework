import { app } from '@db3.ai/app/server';
import { Billing } from '@db3.ai/app/billing';
import { defineCommand } from '@db3.ai/app/cli';

const owner = { name: 'owner', required: true };
const resource = { name: 'resource', required: true };
const price = { name: 'price', required: true };
const time = { name: 'time', required: true };
const ok = { ok: true } as const;

/** Parses an explicit metering time so host time zones do not alter the receipt. */
export function billingTime(value: string): Date {
	const time = new Date(value);
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(time.getTime())) {
		throw new Error('Supply a billing time in RFC 3339.');
	}
	return time;
}

/** The Notes console uses the same durable metering service as a hosted app. */
export const usageCommands = [
	defineCommand({
		name: 'notes:usage:start', description: 'Start or reprice a metered Notes resource.',
		parameters: [owner, resource, price, time],
		/** Preserves the first start on a same-price retry. */
		async handle(input) {
			await app().billing.startUsage({ ownerId: input.owner!, resourceId: input.resource!, price: input.price!, at: billingTime(input.time!) });
			return ok;
		},
	}),
	defineCommand({
		name: 'notes:usage:stop', description: 'Stop a metered Notes resource.',
		parameters: [owner, resource, time],
		/** Closes the current usage span at the supplied time. */
		async handle(input) {
			await app().billing.stopUsage({ ownerId: input.owner!, resourceId: input.resource!, at: billingTime(input.time!) });
			return ok;
		},
	}),
	defineCommand({
		name: 'notes:usage:record', description: 'Record one keyed Notes usage receipt.',
		parameters: [owner, { name: 'receipt', required: true }, price, { name: 'quantity', required: true }, time],
		/** Validates the unsigned quantity before recording the keyed event. */
		async handle(input) {
			const quantity = Number(input.quantity);
			if (!/^\d+$/.test(input.quantity!) || quantity > 0xffffffff) throw new Error('Supply an unsigned 32-bit quantity.');
			await app().billing.recordUse({
				ownerId: input.owner!, key: input.receipt!, price: input.price!, quantity, at: billingTime(input.time!),
			});
			return ok;
		},
	}),
	defineCommand({
		name: 'notes:usage:preview', description: 'Preview one Notes owner’s month-to-date metered usage.',
		parameters: [owner, time],
		/** Uses an explicit preview cutoff with the application's own price file. */
		handle(input) {
			const end = billingTime(input.time!);
			return new Billing({ config: app().billing.config, now: () => end }).previewInvoice(input.owner!);
		},
	}),
];
