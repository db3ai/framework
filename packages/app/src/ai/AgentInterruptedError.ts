import { JobRunStoppedError } from '@db3.ai/app/queue';

/**
 * Ends a running turn because a person asked for their unread steering to be
 * read now. Saved work stays, and the unread messages start the next turn.
 */
export class AgentInterruptedError extends JobRunStoppedError {
	/** Marks the stop as an interrupt rather than a Stop. */
	constructor() {
		super('cancelled', 'Interrupted to read a new message.');
		this.name = 'AgentInterruptedError';
	}
}
