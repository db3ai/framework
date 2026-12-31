import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (!options.length || options.join() === '--check'),
	'Usage: node contracts/sync-native-feature-browser.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');

for (const file of ['features.html', 'features.css', 'features.mjs', 'workspace-memo.mjs']) {
	const source = await readFile(new URL('native/browser/' + file, import.meta.url));
	const destinations = [resolve(go, 'apps/notes/web/notes', file), resolve(rust, 'apps/demo/assets/notes', file)];
	if (file === 'workspace-memo.mjs') destinations.push(new URL('../apps/starter/public/notes/' + file, import.meta.url));
	for (const destination of destinations) {
		if (options.length) assert.ok((await readFile(destination)).equals(source), 'Regenerate the Notes feature browser asset ' + destination);
		else await writeFile(destination, source);
	}
}
