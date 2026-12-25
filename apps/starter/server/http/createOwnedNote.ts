import type { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import { Note } from '../models/Note';
import { forgetNoteStats } from '../models/noteStats';
import { HttpError } from './errors';
import { NoteCreated } from './noteRealtime';

/** Saves a private note and publishes its committed change through the normal Notes path. */
export async function createOwnedNote(application: App, ownerId: string, fields: { title: string; body: string }): Promise<Note> {
	// Keep the account alive until the insert commits so a concurrent merge moves this note
	// or the old account's request fails before inserting it.
	const note = await application.db.transaction(async () => {
		const owner = await UserIdentity.where('id', ownerId).toKnex().forShare().first();
		if (!owner) throw new HttpError(401, 'Please sign in.');
		const record = new Note();
		record.setFromRequest(fields);
		record.assign({ owner: ownerId });
		await record.save();
		return record;
	});
	await forgetNoteStats(application, ownerId);
	await application.events.dispatch(new NoteCreated(ownerId, note.id!));
	return note;
}
