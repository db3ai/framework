import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileNoteAssistant } from '../apps/starter/scripts/buildNoteAssistant.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.length === 1 && options[0] === '--check'),
	'Usage: node contracts/sync-notes-assistant.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const check = options.length === 1;
const app = fileURLToPath(new URL('../apps/starter/', import.meta.url));
const source = resolve(app, 'public/notes');
const files = new Map([
	['assistant.html', await readFile(resolve(source, 'assistant.html'))],
	['assistant.css', await readFile(resolve(source, 'assistant.css'))],
	['assistant.mjs', await compileNoteAssistant()],
]);
const destinations = [source, resolve(go, 'apps/notes/web/notes'), resolve(rust, 'apps/demo/assets/notes')];
for (const directory of destinations) {
	if (!check) await mkdir(directory, { recursive: true });
	for (const [name, contents] of files) {
		if (directory === source && name !== 'assistant.mjs') continue;
		const file = resolve(directory, name);
		if (check) assert.ok((await readFile(file)).equals(contents), 'Regenerate the Notes assistant asset ' + file);
		else await writeFile(file, contents);
	}
}
