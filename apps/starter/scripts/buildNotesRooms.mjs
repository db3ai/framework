import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { build } from 'vite';
import { compileNotesBrowserModule } from './buildNoteAssistant.mjs';

const app = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const websocketImport = '@db3.ai/app/websocket/client';
export const notesWebSocketClient = 'notes/websocket-client.mjs';

/** Builds the shared room component and its existing Notes styles without starting an API. */
export async function compileNotesRooms() {
	const result = await build({
		configFile: false, root: app, logLevel: 'silent', publicDir: false,
		plugins: [vue(), tailwindcss()],
		define: { 'process.env.NODE_ENV': JSON.stringify('production') },
		build: {
			write: false, target: 'es2022',
			rolldownOptions: {
				cwd: app,
				external: [websocketImport],
				output: { paths: { [websocketImport]: './websocket-client.mjs' } },
			},
			lib: { entry: resolve(app, 'client/notesRooms.ts'), formats: ['es'], fileName: () => 'rooms.mjs', cssFileName: 'rooms' },
		},
	});
	const output = (Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output ?? []);
	const assets = new Map(output.map(asset => [
		'notes/' + asset.fileName,
		Buffer.from(asset.type === 'chunk' ? asset.code : asset.source),
	]));
	assert.deepEqual([...assets.keys()].sort(), ['notes/rooms.css', 'notes/rooms.mjs']);
	const license = await readFile(resolve(dirname(require.resolve('vue/package.json')), 'LICENSE'), 'utf8');
	assets.set('notes/rooms.mjs', Buffer.concat([Buffer.from(`/*\n${license.trimEnd()}\n*/\n`), assets.get('notes/rooms.mjs')]));
	assets.set(notesWebSocketClient, Buffer.concat([
		Buffer.from('/* Generated from @db3.ai/app/websocket/client by scripts/buildNotesRooms.mjs. */\n'),
		await compileNotesBrowserModule(fileURLToPath(import.meta.resolve(websocketImport)), 'websocket-client.mjs', { minify: false }),
	]));
	return assets;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	for (const [path, data] of await compileNotesRooms()) await writeFile(resolve(app, 'public', path), data);
}
