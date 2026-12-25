import type { Serializable } from '@db3.ai/app/serialization';
import { Note } from '../models/Note';

/** Stable class and model names kept by the preview producer and every worker. */
export const notePreviewType = 'notes.preview.request';
export const notePreviewModel = 'notes.note';

/** Canonical resource identities shared by preview routes and their worker. */
export const noteId = /^[0-9A-HJKMNP-TV-Z]{26}$/;

interface PreviewState {
	ownerId: string;
	note: Note;
}

/** A preview request constructed with an authenticated owner and a current model instance. */
export class NotePreviewRequest implements Serializable<PreviewState> {
	readonly #state: PreviewState;

	/** Validates the same state when the web role creates it and the worker restores it. */
	constructor(state: PreviewState) {
		if (!state || Object.keys(state).length !== 2 || typeof state.ownerId !== 'string' || !noteId.test(state.ownerId) || !(state.note instanceof Note)) {
			throw new TypeError('Invalid preview request.');
		}
		this.#state = { ownerId: state.ownerId, note: state.note };
	}

	/** Exports the owned resource reference without a snapshot of the note body. */
	toJSON(): PreviewState {
		return { ...this.#state };
	}
}
