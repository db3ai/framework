import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaFile, MediaItem, MediaLibrary, type MediaRows, type MediaRowsInput } from '@db3.ai/app/media';
import { App } from '@db3.ai/app/server';

const fixture = JSON.parse(await readFile(new URL('../fixtures/spreadsheet-rows-v1.json', import.meta.url), 'utf8')) as {
	files: Record<string, { mimeType: string; path?: string; text?: string }>;
	cases: (MediaRowsInput & { file: string; want?: MediaRows; error?: string })[];
};
const endpoint = new URL(process.env.DATABASE_URL!);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
assert.match(endpoint.pathname, /^\/db3_spreadsheet_[a-f0-9]+$/);
const root = await mkdtemp(join(tmpdir(), 'db3-spreadsheet-media-'));
const app = new App({
	config: { security: { key: Buffer.alloc(32, 1) } },
	storage: { default: 'local', environment: {}, disks: { local: { driver: 'local', root } } },
});

try {
	await app.db.install(MediaLibrary, MediaFile, MediaItem);
	const library = await app.media.libraryFor({ scopeType: 'notes.spreadsheet', scopeId: 'owner' });
	const files = new Map<string, MediaFile>();
	for (const [name, file] of Object.entries(fixture.files)) {
		const contents = file.path ? await readFile(new URL('../' + file.path, import.meta.url)) : file.text!;
		files.set(name, await app.media.storeFile({ library, name, mimeType: file.mimeType, contents }));
	}
	for (const { file, want, error, ...input } of fixture.cases) {
		const result = app.media.readRows(files.get(file)!.id, input);
		if (error) await assert.rejects(result, (failure: Error) => failure.message.includes(error));
		else assert.deepEqual(await result, want, JSON.stringify({ file, ...input }));
	}
	const file = files.get('csv')!;
	await app.media.deleteFile(file);
	await assert.rejects(app.media.readRows(file.id, { count: 1 }), /not found/i);
} finally {
	try { await app.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
console.log('TypeScript managed reads verified the shared spreadsheet pages and removed-file behavior.');
