import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.length === 1 && options[0] === '--check'),
	'Usage: node contracts/sync-notes-recovery-page.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const check = options.length === 1;
const source = fileURLToPath(new URL('../apps/starter/public/auth/', import.meta.url));
const nativeDirectories = [resolve(go, 'apps/notes/web/auth'), resolve(rust, 'apps/demo/assets/auth')];

for (const destination of nativeDirectories) {
	if (!check) await mkdir(destination, { recursive: true });
	for (const file of ['recovery.html', 'recovery.css', 'recovery.mjs', 'merge.html', 'merge.mjs', 'sessions.html', 'sessions.mjs']) {
		const original = resolve(source, file);
		const copy = resolve(destination, file);
		if (check) assert.ok((await readFile(original)).equals(await readFile(copy)), 'Regenerate the Notes account asset ' + copy);
		else await copyFile(original, copy);
	}
}
