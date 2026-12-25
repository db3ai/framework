import { ActiveRecord } from '@db3.ai/app/db';

/** Stores one provider hold for an owned note without copying prompts or provider output. */
export class NoteProviderHold extends ActiveRecord.define({
	table: 'notes_ai_output_holds',

	/** Defines the durable provider and token evidence used by admission and reconciliation. */
	fields(field) {
		return {
			id: field.ulid(),
			note: field.string({ column: 'note_id', required: true, length: 26, maxLength: 26, index: true }),
			owner: field.string({ column: 'owner_id', required: true, length: 26, maxLength: 26 }),
			provider: field.string({ required: true, maxLength: 32 }),
			model: field.string({ required: true, maxLength: 255 }),
			requestId: field.string({ column: 'request_id', length: 26, maxLength: 26, required: false }),
			rootRequestId: field.string({ column: 'root_request_id', length: 26, maxLength: 26, required: false }),
			state: field.string({ required: true, maxLength: 16 }),
			heldTokens: field.integer({ column: 'held_tokens', unsigned: true, required: true }),
			reportedTokens: field.integer({ column: 'reported_tokens', unsigned: true, required: false }),
			providerStatus: field.integer({ column: 'provider_status', unsigned: true, required: false }),
			reconcileAfterMs: field.integer({ column: 'reconcile_after_ms', big: true, unsigned: true, required: false }),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
			settledAt: field.timestamp({ column: 'settled_at', required: false }),
		};
	},
}) {}
