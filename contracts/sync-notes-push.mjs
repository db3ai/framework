import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileNotesPush } from '../apps/starter/scripts/buildNotesPush.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.length === 1 && options[0] === '--check'),
	'Usage: node --import tsx contracts/sync-notes-push.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const source = fileURLToPath(new URL('../apps/starter/public', import.meta.url));
const assets = await compileNotesPush();
assets.set('notes/push.html', await readFile(resolve(source, 'notes/push.html')));
for (const destination of [source, resolve(go, 'apps/notes/web'), resolve(rust, 'apps/demo/assets')]) {
	for (const [path, data] of assets) {
		if (destination === source && path === 'notes/push.html') continue;
		const file = resolve(destination, path);
		if (options.length) assert.ok((await readFile(file)).equals(data), 'Regenerate the Notes push asset ' + file);
		else {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, data);
		}
	}
}
