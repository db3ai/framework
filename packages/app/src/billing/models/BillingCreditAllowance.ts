import { ActiveRecord, type FieldBuilder } from '../../db';

/** A wallet's monthly credits. Each period's grant is added on first read or spend in that period. */
export class BillingCreditAllowance extends ActiveRecord {
	static override table = 'billing_credit_allowances';
	static override requestFillable: string[] = [];
	static override comment = 'Monthly use-or-lose credits per wallet and bucket.';

	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			accountId: field.string({ column: 'account_id', required: true, length: 26, maxLength: 26, indexes: [{ name: 'billing_credit_allowances_wallet', columns: ['account_id', 'wallet', 'bucket'] }] }),
			wallet: field.string({ length: 191, maxLength: 191, comment: 'App-chosen split of the owner, such as website:42; null for the owner itself.' }),
			bucket: field.string({ required: true, length: 120, maxLength: 120 }),
			credits: field.integer({ required: true, unsigned: true }),
			anchor: field.timestamp({ comment: 'Periods count monthly from here; null follows calendar months (the owner bill).' }),
			firstPeriod: field.choice({ column: 'first_period', required: true, default: 'full', choices: ['full', 'prorated'] }),
			startedAt: field.timestamp({ column: 'started_at', required: true, comment: 'When it began or last resumed; that period may be prorated.' }),
			resumed: field.boolean({ required: true, default: false, comment: 'startedAt is a resume, which is always prorated.' }),
			pausedAt: field.timestamp({ column: 'paused_at' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
			updatedAt: field.timestamp({ column: 'updated_at', auto: 'both' }),
		};
	}

	declare id: string;
	declare accountId: string;
	declare wallet: string | null;
	declare bucket: string;
	declare credits: number;
	declare anchor: Date | null;
	declare firstPeriod: 'full' | 'prorated';
	declare startedAt: Date;
	declare resumed: boolean;
	declare pausedAt: Date | null;
	declare createdAt: Date;
	declare updatedAt: Date;
}
