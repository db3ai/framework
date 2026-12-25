import { ActiveRecord } from '@db3.ai/app/db';

/** Keeps one short-lived, application-sealed delivery request for each mail recovery job. */
export class RecoveryMailDelivery extends ActiveRecord.define({
	table: 'notes_recovery_deliveries',

	/** Defines the immutable receipt identity and the columns needed for retry and cleanup. */
	fields(field) {
		return {
			id: field.string({ length: 36, required: true, primary: true }),
			deadlineAt: field.timestamp({ column: 'deadline_at', required: true, index: true }),
			sealed: field.text(),
			settled: field.boolean({ required: true, default: false }),
		};
	},
}) {}
