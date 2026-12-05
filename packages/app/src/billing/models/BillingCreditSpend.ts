import { ActiveRecord, type FieldBuilder } from '../../db';

/** Which grant paid how much of a spend, so a refund goes back to the same grants. */
export interface BillingCreditAllocation {
	readonly grantId: string;
	readonly credits: number;
}

/** Credits leaving one wallet for one keyed piece of work. */
export class BillingCreditSpend extends ActiveRecord {
	static override table = 'billing_credit_spends';
	static override requestFillable: string[] = [];
	static override comment = 'Credits spent by keyed work, the grants that paid them and any shortfall still owed.';

	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			accountId: field.string({ column: 'account_id', required: true, length: 26, maxLength: 26, indexes: [{ name: 'billing_credit_spends_wallet', columns: ['account_id', 'wallet', 'bucket'] }] }),
			wallet: field.string({ length: 191, maxLength: 191, comment: 'App-chosen split of the owner, such as website:42; null for the owner itself.' }),
			bucket: field.string({ required: true, length: 120, maxLength: 120 }),
			credits: field.integer({ required: true, unsigned: true }),
			owed: field.integer({ required: true, unsigned: true, default: 0, comment: 'Part of credits no grant paid yet; the next grant pays it.' }),
			allocations: field.json<BillingCreditAllocation[]>({ required: true }),
			key: field.string({ required: true, length: 255, maxLength: 255, unique: true }),
			source: field.string({ required: true, length: 120, maxLength: 120, comment: 'What spent the credits, such as an app id or agent name.' }),
			refundedAt: field.timestamp({ column: 'refunded_at' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create', index: true }),
		};
	}

	declare id: string;
	declare accountId: string;
	declare wallet: string | null;
	declare bucket: string;
	declare credits: number;
	declare owed: number;
	declare allocations: BillingCreditAllocation[];
	declare key: string;
	declare source: string;
	declare refundedAt: Date | null;
	declare createdAt: Date;
}
