import { defineAgent } from '@db3.ai/app/ai';

/** Applies the Notes application's tool policy and reply format to the editable agent files. */
export const NoteReview = defineAgent({
	name: 'note-review',
	from: 'note-review',
	/** Appends the application reply policy to the latest rendered file prompt. */
	instructions: ({ base }) => `${base}\nWhen asked for a count, begin with the number.`,
	/** Keeps the excerpt review limited to the registered word-count tool. */
	tools: ({ base }) => {
		const count = base.find(tool => tool.name === 'note_word_count');
		return count ? [count] : [];
	},
});
