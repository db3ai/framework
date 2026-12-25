import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { build } from 'vite';

const [go, rust, ...options] = process.argv.slice(2);
assert.ok(go && rust && (!options.length || options.length === 1 && options[0] === '--check'),
	'Usage: node contracts/sync-notes-workflow-designer.mjs GO_CHECKOUT RUST_CHECKOUT [--check]');
const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'contracts/browser');
const result = await build({
	root, configFile: false, publicDir: false, logLevel: 'silent',
	plugins: [vue()],
	define: { 'process.env.NODE_ENV': JSON.stringify('production') },
	build: {
		write: false, target: 'es2022',
		lib: { entry: join(source, 'notesWorkflowDesigner.ts'), formats: ['es'], fileName: () => 'editor.mjs', cssFileName: 'editor' },
	},
});
const assets = new Map((Array.isArray(result) ? result : [result]).flatMap(bundle => bundle.output ?? [])
	.map(output => [output.fileName, output.type === 'chunk' ? output.code : output.source]));
assert.deepEqual([...assets.keys()].sort(), ['editor.css', 'editor.mjs']);
assert.doesNotMatch(String(assets.get('editor.mjs')), /\bprocess\.env\b/, 'The editor bundle must run in a browser.');
const dependencies = ['vue', '@lucide/vue'];
const licenses = await Promise.all(dependencies.map(dependency => readFile(join(root, 'node_modules', dependency, 'LICENSE'), 'utf8')));
const bundle = JSON.stringify({
	page: await readFile(join(source, 'notes-workflow-designer.html'), 'utf8'),
	style: String(assets.get('editor.css')),
	script: `/*\n${licenses.map(license => license.trim()).join('\n\n')}\n*/\n${String(assets.get('editor.mjs'))}`,
}, null, '\t') + '\n';
for (const path of [
	join(root, 'apps/starter/server/workflow/workflow-designer-assets.json'),
	resolve(go, 'apps/notes/web/notes/workflow-designer-assets.json'),
	resolve(rust, 'apps/demo/assets/notes/workflow-designer-assets.json'),
]) {
	if (options.length) assert.equal(await readFile(path, 'utf8'), bundle, 'Regenerate the Workflow Designer assets at ' + path);
	else await writeFile(path, bundle);
}
