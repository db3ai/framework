import { ActiveRecord } from '@db3.ai/app/db';

/** Stores the cooldown before the recovery worker resolves a Notes address. */
export class RecoveryAdmission extends ActiveRecord.define({
	table: 'notes_recovery_admissions',

	/** Declares the address digest and the expiry index used for bounded cleanup. */
	fields(field) {
		return {
			id: field.string({ length: 64, required: true, primary: true }),
			nextAt: field.timestamp({ column: 'next_at', index: true }),
		};
	},
}) {}
