import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const app = fileURLToPath(new URL('../', import.meta.url));
const base = '/assets/notes-guide/';
const entries = ['client/notes-guide/guide.css', 'client/notes-guide/article.css'];
const manifestName = 'guide-entry-manifest.json';

/** Compiles real CSS entries and packages their Vite URLs with the corresponding bytes. */
export async function compileNotesGuideAssets() {
	const result = await build({
		root: app, configFile: false, publicDir: false, base, logLevel: 'silent',
		build: {
			write: false, assetsDir: '', cssCodeSplit: true, manifest: manifestName,
			rolldownOptions: { input: entries.map(entry => resolve(app, entry)) },
		},
	});
	const bundle = (Array.isArray(result) ? result : [result]).flatMap(item => item.output ?? []);
	const outputs = new Map(bundle.filter(asset => asset.type === 'asset').map(asset => [asset.fileName, asset.source]));
	const vite = JSON.parse(outputs.get(manifestName));
	const manifest = {};
	const files = {};
	for (const source of entries) {
		const asset = vite[source]?.file;
		assert.match(asset, /^[A-Za-z0-9_-]+-[A-Za-z0-9_-]+\.css$/, 'The guide requires a hashed CSS entry');
		const content = outputs.get(asset);
		assert.ok(content?.length, 'Missing guide asset ' + asset);
		const href = base + asset;
		manifest[source] = [href];
		files[href] = Buffer.from(content).toString('utf8');
	}
	return Buffer.from(JSON.stringify({ manifest, files }, null, '\t') + '\n');
}

/** Replaces the manifest and asset bytes together so a startup can read a complete build. */
export async function writeNotesGuideAssets(destination, assets) {
	const temporary = `${destination}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, assets, { flag: 'wx' });
		await rename(temporary, destination);
	} finally {
		await rm(temporary, { force: true });
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	await writeNotesGuideAssets(resolve(app, 'server/http/notes-guide-assets.json'), await compileNotesGuideAssets());
}
