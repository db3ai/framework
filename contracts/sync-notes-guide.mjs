import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileNotesGuideAssets, writeNotesGuideAssets } from '../apps/starter/scripts/buildNotesGuideAssets.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.join() === '--check'),
	'Usage: node contracts/sync-notes-guide.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const source = await readFile(new URL('../apps/starter/server/http/notes-guide.json', import.meta.url));
const assets = await compileNotesGuideAssets();

for (const copy of [resolve(go, 'apps/notes/web/notes/guide.json'), resolve(rust, 'apps/demo/assets/notes/guide.json')]) {
	if (options.length) assert.ok((await readFile(copy)).equals(source), 'Regenerate the Notes guide content ' + copy);
	else await writeFile(copy, source);
}

for (const copy of [
	fileURLToPath(new URL('../apps/starter/server/http/notes-guide-assets.json', import.meta.url)),
	resolve(go, 'apps/notes/web/notes/guide-assets.json'),
	resolve(rust, 'apps/demo/assets/notes/guide-assets.json'),
]) {
	if (options.length) assert.ok((await readFile(copy)).equals(assets), 'Regenerate the built Notes guide assets ' + copy);
	else await writeNotesGuideAssets(copy, assets);
}
