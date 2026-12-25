import { NoteAssistant } from '../ai/noteConversations';
import { noteWordCount } from '../ai/noteWordCount';
import { NoteReview } from './NoteReview';
import { noteFileEditor } from './NoteFileEditor';

const codingRoot = process.env.DB3_NOTES_CODING_ROOT?.trim();
const shellRunner = process.env.DB3_NOTES_SHELL_RUNNER?.trim();

/** Discovers built-in Notes agents and the operator's optional file editor. */
export const agents = [NoteAssistant, NoteReview, ...(codingRoot ? [noteFileEditor(codingRoot, shellRunner)] : [])];

/** Makes the deterministic text tool available to the file-defined Note Review agent. */
export const tools = [noteWordCount];
