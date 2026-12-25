import { ActiveRecord } from '@db3.ai/app/db';

/** A private note. Its owner is assigned by authenticated server code, never request data. */
export class Note extends ActiveRecord.define({
	table: 'notes',
	requestFillable: ['title', 'body'],
	labelFields: ['title'],

	/** Defines field validation, logical names and database storage in one place. */
	fields(field) {
		return {
			id: field.ulid(),
			owner: field.string({ column: 'owner_id', required: true, length: 26, maxLength: 26, index: true }),
			title: field.string({ label: 'Title', required: true, maxLength: 120 }),
			body: field.text({ label: 'Note', required: true, maxLength: 20_000 }),
			createdAt: field.timestamp({ column: 'created_at', precision: 3, auto: 'create' }),
			updatedAt: field.timestamp({ column: 'updated_at', precision: 3, auto: 'both' }),
		};
	},
}) {}
