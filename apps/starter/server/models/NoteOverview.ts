import { ActiveProjection, type ProjectionFieldBuilder } from '@db3.ai/app/db';
import { MediaFile, MediaLibrary } from '@db3.ai/app/media';
import { Note } from './Note';
import { NoteAttachment, noteAttachmentLibrary } from './NoteAttachment';

/** A read-only note and its highest-id attachment, ready for the private overview API. */
export class NoteOverview extends ActiveProjection {
	/** Reuses persisted field conversion while exposing only the selected public values. */
	static override fields(field: ProjectionFieldBuilder) {
		return {
			...field.fromModel(Note, { fields: ['id', 'title', 'createdAt'], aliases: { createdAt: 'note_created_at' } }),
			attachmentId: field.from(MediaFile, 'id', { alias: 'attachment_id' }),
			attachmentName: field.from(MediaFile, 'name', { alias: 'attachment_name' }),
		};
	}

	/** Reads the note and its current attachment from one owner-scoped SQL result. */
	static async findOwned(owner: string, id: string): Promise<NoteOverview | null> {
		const row = await Note.getDb().from({ n: Note.table })
			.joinRaw(`LEFT JOIN ?? f ON f.id=(
				SELECT file.id FROM ?? a
				JOIN ?? file ON file.id=a.file_id AND file.retired_at IS NULL
				JOIN ?? l ON l.id=file.library_id
				WHERE a.note_id=? AND l.scope_type=? AND l.scope_id=? AND l.library_key=?
				ORDER BY file.id DESC LIMIT 1
			)`, [MediaFile.table, NoteAttachment.table, MediaFile.table, MediaLibrary.table,
				id, noteAttachmentLibrary.scopeType, id, noteAttachmentLibrary.key])
			.where({ 'n.id': id, 'n.owner_id': owner })
			.first('n.id', 'n.title', 'n.created_at as note_created_at', 'f.id as attachment_id', 'f.name as attachment_name');
		return row ? this.fromDb(row) : null;
	}
}
