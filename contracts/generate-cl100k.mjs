import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import cl100k from 'js-tiktoken/ranks/cl100k_base';

const [go, rust, action = '--check'] = process.argv.slice(2);
assert.ok(go && rust && ['--check', '--write'].includes(action), 'Supply both native checkouts and --check or --write.');
assert.equal(process.versions.unicode, '17.0', 'Use the edition contract’s Node Unicode 17.0 tables.');

/** Expands the pinned tokenizer export in rank order and verifies the canonical OpenAI vocabulary. */
function ranks() {
	const tokens = [];
	const hash = createHash('sha256');
	for (const group of cl100k.bpe_ranks.split('\n').filter(Boolean)) {
		const [marker, offset, ...encoded] = group.split(' ');
		assert.equal(marker, '!');
		assert.equal(Number(offset), tokens.length);
		for (const token of encoded) {
			const bytes = Buffer.from(token, 'base64');
			assert.ok(bytes.length > 0 && bytes.length <= 255 && bytes.toString('base64') === token);
			hash.update(`${token} ${tokens.length}\n`);
			tokens.push(Buffer.concat([Buffer.of(bytes.length), bytes]));
		}
	}
	assert.equal(hash.digest('hex'), '223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7');
	return tokens;
}

/** Captures the pinned ECMAScript Unicode letter and number sets as ordered, inclusive ranges. */
function characterClasses() {
	const classes = [];
	const letter = /\p{L}/u;
	const number = /\p{N}/u;
	for (let point = 0; point <= 0x10ffff; point += 1) {
		const character = String.fromCodePoint(point);
		const kind = letter.test(character) ? 'L' : number.test(character) ? 'N' : '';
		if (!kind) continue;
		const previous = classes.at(-1);
		if (previous?.kind === kind && previous.end + 1 === point) previous.end = point;
		else classes.push({ start: point, end: point, kind });
	}
	return classes;
}

/** Serializes the pinned regex for Rust with explicit ECMAScript character classes. */
function rustPattern(classes) {
	/** Escapes one Unicode scalar for a Rust character class. */
	function escape(value) { return `\\x{${value.toString(16)}}`; }
	/** Builds an explicit class without depending on the Rust compiler's Unicode revision. */
	function charset(kind) {
		return classes.filter(range => range.kind === kind)
			.map(({ start, end }) => start === end ? escape(start) : `${escape(start)}-${escape(end)}`).join('');
	}
	const letters = charset('L');
	const numbers = charset('N');
	const spaces = '\\x{9}-\\x{d}\\x{20}\\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}';
	const pattern = cl100k.pat_str
		.replace('[^\\r\\n\\p{L}\\p{N}]', `[^\\r\\n${letters}${numbers}]`)
		.replace('[^\\s\\p{L}\\p{N}]', `[^${spaces}${letters}${numbers}]`)
		.replace('\\p{L}+', `[${letters}]+`)
		.replace('\\p{N}{1,3}', `[${numbers}]{1,3}`)
		.replaceAll('\\s', `[${spaces}]`)
		.replaceAll('\\S', `[^${spaces}]`);
	assert.ok(!pattern.includes('\\p{') && !pattern.includes('\\s') && !pattern.includes('\\S'));
	return Buffer.from(pattern);
}

const tokens = ranks();
const classes = characterClasses();
const regex = rustPattern(classes);
const header = Buffer.alloc(20);
header.write('CL100K\x01\x00');
header.writeUInt32LE(tokens.length, 8);
header.writeUInt32LE(classes.length, 12);
header.writeUInt32LE(regex.length, 16);
const lookup = Buffer.alloc(classes.length * 9);
for (const [index, range] of classes.entries()) {
	lookup.writeUInt32LE(range.start, index * 9);
	lookup.writeUInt32LE(range.end, index * 9 + 4);
	lookup.write(range.kind, index * 9 + 8, 1);
}
const data = Buffer.concat([header, ...tokens, lookup, regex]);
for (const path of [resolve(go, 'ai/internal/cl100k/data.bin'), resolve(rust, 'packages/app/src/ai/cl100k.bin')]) {
	if (action === '--write') {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, data);
	} else {
		assert.ok(data.equals(await readFile(path)), `${path} differs from the pinned tokenizer. Generate both native assets together.`);
	}
}
