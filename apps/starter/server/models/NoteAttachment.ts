import { ActiveRecord } from '@db3.ai/app/db';
import { MediaFile } from '@db3.ai/app/media';
import { Note } from './Note';

/** The media namespace shared by adopted attachment reads and writes. */
export const noteAttachmentLibrary = { scopeType: 'notes.note', key: 'attachments' } as const;

/** Associates one private managed file with a note. The note remains until its files are removed. */
export class NoteAttachment extends ActiveRecord.define({
	table: 'note_attachments',
	/** Keeps adoption unique and prevents note deletion from leaking managed bytes. */
	fields(field) {
		return {
			id: field.ulid(),
			note: field.link(() => Note, { column: 'note_id', required: true, index: true, onDelete: 'RESTRICT' }),
			file: field.link(() => MediaFile, { column: 'file_id', required: true, unique: true, onDelete: 'CASCADE' }),
		};
	},
}) {}
