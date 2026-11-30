import { ActiveRecord } from '../db/ActiveRecord';

/** A short note an agent keeps about one subject in a scope, such as a project's brand colours. */
export class AiMemory extends ActiveRecord.define({
	table: 'ai_memories',
	fields: field => ({
		id: field.ulid(),
		scope: field.string({ required: true, length: 191, column: 'scope_id', indexes: [{ name: 'ai_memories_scope_subject_unique', columns: ['scope_id', 'subject'], unique: true }] }),
		subject: field.string({ required: true, length: 120 }),
		content: field.text({ required: true, trim: false }),
		/** The conversation that last wrote it, or null for a person's edit. */
		conversation: field.string({ length: 26, column: 'conversation_id' }),
		createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		updatedAt: field.timestamp({ column: 'updated_at', auto: 'update' }),
	}),
}) {
	declare id: string;
	declare scope: string;
	declare subject: string;
	declare content: string;
	declare conversation: string | null;
}
