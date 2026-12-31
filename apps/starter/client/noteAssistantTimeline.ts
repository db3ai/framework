import type { AgentConversationSnapshot } from '@db3.ai/app/ai/client';

/** Keeps stable browser rows as deltas and saved items arrive under the same identity. */
export class NoteAssistantTimeline {
	#rows = new Map<string, { element: HTMLLIElement; heading: HTMLElement; text: HTMLParagraphElement }>();

	/** Takes ownership of the ordered transcript element. */
	constructor(readonly list: HTMLOListElement) {}

	/** Updates existing text nodes and preserves keyboard focus and reading position. */
	render(snapshot: AgentConversationSnapshot | null): void {
		const following = this.list.scrollHeight - this.list.clientHeight - this.list.scrollTop < 48;
		const messages = (snapshot?.timeline ?? []).filter(item => item.kind === 'message');
		const present = new Set(messages.map(message => message.id));
		for (const [id, row] of this.#rows) {
			if (!present.has(id)) {
				row.element.remove();
				this.#rows.delete(id);
			}
		}
		let next = this.list.firstChild;
		for (const message of messages) {
			let row = this.#rows.get(message.id);
			if (!row) {
				const element = document.createElement('li');
				const heading = document.createElement('strong');
				const text = document.createElement('p');
				element.append(heading, text);
				row = { element, heading, text };
				this.#rows.set(message.id, row);
			}
			row.element.dataset.role = message.role;
			row.element.dataset.streaming = String(Boolean(message.streaming));
			row.heading.textContent = message.role === 'user' ? 'You' : 'Notes assistant';
			if (row.text.textContent !== message.content) row.text.textContent = message.content;
			if (row.element !== next) this.list.insertBefore(row.element, next);
			next = row.element.nextSibling;
		}
		if (following) this.list.scrollTop = this.list.scrollHeight;
	}
}
