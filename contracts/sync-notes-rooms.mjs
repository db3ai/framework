import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileNotesRooms, notesWebSocketClient } from '../apps/starter/scripts/buildNotesRooms.mjs';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (options.length === 0 || options.join() === '--check'),
	'Usage: node contracts/sync-notes-rooms.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const source = fileURLToPath(new URL('../apps/starter/public', import.meta.url));
const assets = await compileNotesRooms();
assets.set('notes/rooms.html', await readFile(resolve(source, 'notes/rooms.html')));
for (const [destination, clientSource] of [
	[source, resolve(source, notesWebSocketClient)],
	[resolve(go, 'apps/notes/web'), resolve(go, 'websocket/client.mjs')],
	[resolve(rust, 'apps/demo/assets'), resolve(rust, 'packages/app/src/websocket/client.js')],
]) {
	for (const [path, data] of assets) {
		if (destination === source && path === 'notes/rooms.html') continue;
		const file = path === notesWebSocketClient ? clientSource : resolve(destination, path);
		if (options.length) assert.ok((await readFile(file)).equals(data), 'Regenerate the Notes room asset ' + file);
		else {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, data);
		}
	}
}
