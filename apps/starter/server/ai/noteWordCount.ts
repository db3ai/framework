import { defineTool } from '@db3.ai/app/ai';
import { z } from 'zod';

/** Counts words in submitted text using the shared Notes tool contract. */
export const noteWordCount = defineTool({
	name: 'note_word_count',
	title: 'Count words',
	description: 'Count words separated by ASCII whitespace in the supplied text.',
	parameters: z.object({ text: z.string().max(20_000) }).strict(),
	/** Calculates the word count of the supplied excerpt. */
	run({ text }) {
		return { count: text.match(/[^\t\n\v\f\r ]+/g)?.length ?? 0 };
	},
});
