import { ActiveRecord } from '@db3.ai/app/db';

/** Query model over the migration-owned view of current Notes embeddings. */
export class NoteSearchMatch extends ActiveRecord.define({
	table: 'notes_semantic_search',
	/** Declares the view columns and omits the private native vector by default. */
	fields(field) {
		return {
			id: field.ulid(),
			owner: field.string({ column: 'owner_id', required: true }),
			title: field.string({ required: true }),
			model: field.string({ required: true }),
			embedding: field.vector({ dimensions: 1536, required: true, hidden: true, index: false }),
		};
	},
}) {}
