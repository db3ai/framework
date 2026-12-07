import { ActiveRecord, type FieldBuilder } from '../../db';

/** Credits set aside for work that is running. Not a charge; it ends at its key's spend, release or `until`. */
export class BillingCreditHold extends ActiveRecord {
	static override table = 'billing_credit_holds';
	static override requestFillable: string[] = [];
	static override comment = 'Credits set aside for running work so parallel work cannot spend them twice.';

	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			accountId: field.string({ column: 'account_id', required: true, length: 26, maxLength: 26, indexes: [{ name: 'billing_credit_holds_wallet', columns: ['account_id', 'wallet', 'bucket'] }] }),
			wallet: field.string({ length: 191, maxLength: 191, comment: 'App-chosen split of the owner, such as website:42; null for the owner itself.' }),
			bucket: field.string({ required: true, length: 120, maxLength: 120 }),
			credits: field.integer({ required: true, unsigned: true }),
			key: field.string({ required: true, length: 255, maxLength: 255, unique: true }),
			until: field.timestamp({ required: true }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		};
	}

	declare id: string;
	declare accountId: string;
	declare wallet: string | null;
	declare bucket: string;
	declare credits: number;
	declare key: string;
	declare until: Date;
	declare createdAt: Date;
}
