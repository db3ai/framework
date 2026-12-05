import { ActiveRecord, type FieldBuilder } from '../../db';

/** Credits arriving in one wallet: a pack, coupon, monthly allowance, admin grant or refund. */
export class BillingCreditGrant extends ActiveRecord {
	static override table = 'billing_credit_grants';
	static override requestFillable: string[] = [];
	static override comment = 'Credits granted to a wallet, with what is left of them and when they expire.';

	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			accountId: field.string({ column: 'account_id', required: true, length: 26, maxLength: 26, indexes: [{ name: 'billing_credit_grants_wallet', columns: ['account_id', 'wallet', 'bucket'] }] }),
			wallet: field.string({ length: 191, maxLength: 191, comment: 'App-chosen split of the owner, such as website:42; null for the owner itself.' }),
			bucket: field.string({ required: true, length: 120, maxLength: 120 }),
			credits: field.integer({ required: true, unsigned: true }),
			remaining: field.integer({ required: true, unsigned: true, comment: 'Credits not yet spent.' }),
			expiresAt: field.timestamp({ column: 'expires_at', comment: 'Null: lasts until spent.' }),
			key: field.string({ required: true, length: 255, maxLength: 255, unique: true }),
			source: field.string({ required: true, length: 120, maxLength: 120, comment: 'pack, allowance, coupon, admin, owed, ...' }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		};
	}

	declare id: string;
	declare accountId: string;
	declare wallet: string | null;
	declare bucket: string;
	declare credits: number;
	declare remaining: number;
	declare expiresAt: Date | null;
	declare key: string;
	declare source: string;
	declare createdAt: Date;
}
