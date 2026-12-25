import { UserIdentity } from '@db3.ai/app/auth';
import type { FieldBuilder } from '@db3.ai/app/db';

/** Adds Notes fields to the configured authentication identity. */
export class NotesIdentity extends UserIdentity {
	static override requestFillable = ['name', 'email'];

	/** Preserves authentication fields and adds the Notes view and private lifecycle stage. */
	static override fields(field: FieldBuilder) {
		return {
			...UserIdentity.fields(field),
			noteView: field.string({ column: 'notes_view', length: 4, maxLength: 4 }),
			lifecycleStage: field.string({ column: 'notes_lifecycle_stage', length: 32, maxLength: 32, hidden: true }),
		};
	}

	/** Initializes the lifecycle field for new identities created by either sign-in method. */
	override async save(): Promise<this> {
		if (!this.isPersisted()) this.set('lifecycleStage', 'account_created');
		return super.save();
	}
}
