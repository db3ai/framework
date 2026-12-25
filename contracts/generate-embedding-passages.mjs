import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { chunkEmbeddingText } from '../packages/app/src/ai/chunkEmbeddingText.ts';

const action = process.argv[2] ?? '--check';
const fixture = new URL('fixtures/embedding-passages-v1.json', import.meta.url);
assert.ok(['--check', '--write'].includes(action));

const samples = [
	['fits-whole', '# Restore rehearsal\n\nCheck storage and then sign in. 🔐', { context: 'Title: Rehearsal' }],
	['sections-and-overlap', '# Guide\n\n## Maintenance\n\n' + 'Wood needs regular annual care.\n\n'.repeat(12)
		+ '## Delivery ###\n\n' + 'Delivery is available nationwide.\n\n'.repeat(20), { maxTokens: 128, overlapTokens: 20 }],
	['fences-and-line-endings', '# Release\r\n\u2028## Checks ###\r\n' + 'Fence notes before the block.\r\n'.repeat(10)
		+ '```text\n# Hidden\n' + 'literal data\r\n'.repeat(20) + '~~~\n# Still hidden\n```\n## Final\r\n'
		+ 'A closing sentence. '.repeat(28), { maxTokens: 96, overlapTokens: 11 }],
	['raw-window-emoji', '-'.repeat(511) + '🪵Z', { maxTokens: 64, overlapTokens: 0 }],
	['raw-window-context', '-'.repeat(63) + '🪵Z', { maxTokens: 64, overlapTokens: 0, context: ' '.repeat(10) + '-'.repeat(63) + '🔐 end' }],
	['new-unicode-and-numbers', ('\u{16EA0}\u{16EA1}\u{10D40}\u{10D41}\u{10D42}\u{10D43} 🧑🏽‍💻 木材。 é\u0301 Ⅶ①⑽123\n').repeat(28),
		{ maxTokens: 111, overlapTokens: 17, context: 'Title: Unicode 17' }],
	['ecmascript-whitespace', "\ufeff a  X\u00a0🧪\u0085b\t\r\n\r\n  👋\u2028\u2029\u2007\u200a 'S 'Re 'VE 'LL  \r\n".repeat(34), { maxTokens: 85 }],
	['literal-special-tokens', '<|endoftext|> <|fim_suffix|> <|endofprompt|>\n'.repeat(35), { maxTokens: 100, overlapTokens: 1 }],
	['dense-byte-pairs', 'aZ09/+=_'.repeat(350), { maxTokens: 99, overlapTokens: 0 }],
	['long-context-and-title', '# ' + 'exceptionally long heading / '.repeat(60) + '\n\n' + 'A sentence with a second thought. '.repeat(18),
		{ context: 'source title and description '.repeat(75), maxTokens: 76, overlapTokens: 14 }],
	['odd-budget', 'An odd budget accepts 32 tokens of overlap when its ceiling is 65.\n\n'.repeat(20), { maxTokens: 65, overlapTokens: 32 }],
	['blank-source', '\ufeff\u00a0\u2002\n\r\t', {}],
	['invalid-ceiling', 'text', { maxTokens: 8192 }],
	['invalid-overlap', 'text', { maxTokens: 64, overlapTokens: 32 }],
];

/** Builds deterministic mixed-script inputs that exercise adjacent-token and UTF-16 search choices. */
function mixedInputs() {
	const choices = ['a', ' A', '  ', '😀', 'ℤ', '𐐀', '१२', '\r', '\n', '\u0085', '\ufeff', '。', '_', "'lL", 'Ⅱ', ' ', '́', '\u2029', '東京', ' @', '\t'];
	let seed = 0x40bc1a57;
	return Array.from({ length: 10 }, (_, index) => {
		const text = Array.from({ length: 310 }, () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return choices[Math.floor(seed / 2 ** 32 * choices.length)];
		}).join('');
		return [`mixed-${index + 1}`, text, { maxTokens: 64 + index * 13, overlapTokens: index + 1 }];
	});
}

const cases = [...samples, ...mixedInputs()].map(([name, text, options]) => {
	let chunks;
	try {
		chunks = chunkEmbeddingText(text, options);
	} catch (error) {
		assert.ok(name.startsWith('invalid-'), `${name}: ${error.message}`);
		return { name, text, options, error: error.message };
	}
	let covered = 0;
	for (const [index, chunk] of chunks.entries()) {
		assert.equal(chunk.index, index);
		assert.ok(chunk.text.isWellFormed() && chunk.input.isWellFormed(), name);
		assert.equal(chunk.text, text.slice(chunk.start, chunk.end), name);
		assert.ok(chunk.start <= covered && chunk.end > covered && chunk.tokens <= (options.maxTokens ?? 8000), name);
		covered = chunk.end;
	}
	assert.equal(covered, text.trim() ? text.length : 0, name);
	return { name, text, options, chunks };
});
const result = JSON.stringify({ cases }, null, '\t') + '\n';
if (action === '--write') await writeFile(fixture, result);
else assert.equal(await readFile(fixture, 'utf8'), result, 'The shared embedding passage fixtures must match the pinned TypeScript implementation.');
