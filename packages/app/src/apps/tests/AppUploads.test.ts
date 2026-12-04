import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { App } from '@db3.ai/app/server';
import { defineSubApp, AppRouteError } from '@db3.ai/app/apps';
import { registerAppRoutes } from '@db3.ai/app/apps/fastify';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';

let database: GeneratedTestDatabase;
let root: string;
let application: App;
let server: FastifyInstance;

/** A sub app with one upload route, whose library refuses everyone but the owner. */
const files = defineSubApp({
	manifest: { id: 'files', name: 'Files', version: '1.0.0', icon: '◎', navigation: [] },
	create: () => ({}),
	routes: [
		{
			method: 'POST', path: '/boxes/:box/files', status: 201,
			upload: {
				types: [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES],
				maxBytes: 1024 * 1024,
				folderPath: '/Uploads',
				async library({ actor, params }) {
					if (actor.id !== 'owner') throw new AppRouteError(403, 'Not your box.');
					return application.media.libraryFor({ scopeType: 'test.box', scopeId: params.box! });
				},
			},
			handle: ({ file }) => ({ id: file!.id, name: file!.name, mimeType: file!.mimeType, size: file!.size }),
		},
		{
			method: 'GET', path: '/boxes/:box/files/:file',
			download: {
				async library({ actor, params }) {
					if (actor.id !== 'owner') throw new AppRouteError(403, 'Not your box.');
					return application.media.libraryFor({ scopeType: 'test.box', scopeId: params.box! });
				},
			},
		},
		{ method: 'POST', path: '/notes', handle: ({ body }) => body },
	],
});

/** Sends a file the way the browser does. */
function send(name: string, body: Buffer | string, actor = 'owner', url = '/api/apps/files/boxes/one/files') {
	return server.inject({ method: 'POST', url, headers: { authorization: actor, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) }, payload: body });
}

beforeEach(async () => {
	database = await createGeneratedTestDatabase('app_uploads');
	root = await mkdtemp(join(tmpdir(), 'db3-uploads-'));
	application = new App({ db: database.db, apps: { files }, storage: { default: 'local', disks: { local: { driver: 'local', root } } } });
	await application.db.install(MediaLibrary, MediaFile, MediaItem);
	await application.apps.install('files');
	await application.apps.boot();
	server = Fastify();
	registerAppRoutes(server, application.apps, async request => ({ id: String(request.headers.authorization) }));
});

afterEach(async () => {
	try { await server.close(); await application.close(); }
	finally { await database.destroy(); await rm(root, { recursive: true, force: true }); }
});

describe('upload routes', () => {
	it('stores documents in media with the type their kind decides', async () => {
		const pdf = await send('Quote.pdf', Buffer.from('%PDF-1.7\nsynthetic'));
		expect(pdf.statusCode).toBe(201);
		expect(pdf.json()).toMatchObject({ name: 'Quote.pdf', mimeType: 'application/pdf', size: 18 });
		const csv = await send('rows.csv', 'name,total\nAda,3\n');
		expect(csv.json()).toMatchObject({ mimeType: 'text/csv' });
		const docx = await send('Brief.docx', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]));
		expect(docx.json()).toMatchObject({ mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
		const stored = await MediaFile.find(pdf.json().id);
		expect((await application.media.readFile(stored!)).toString()).toBe('%PDF-1.7\nsynthetic');
		expect(await MediaItem.where({ path: '/Uploads/Quote.pdf' }).count()).toBe(1);
	});

	it('decodes and writes images again', async () => {
		const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#336699' } }).png().toBuffer();
		const response = await send('shot.png', Buffer.concat([png, Buffer.from('hidden trailing bytes')]));
		expect(response.statusCode).toBe(201);
		const stored = await application.media.readFile(response.json().id);
		expect(stored.includes(Buffer.from('hidden trailing bytes'))).toBe(false);
	});

	it('refuses before storing anything when the caller, kind, bytes or size are wrong', async () => {
		expect((await send('Quote.pdf', '%PDF-1.7', 'stranger')).json()).toEqual({ message: 'Not your box.' });
		expect((await send('tool.exe', 'MZ')).json()).toEqual({ message: 'Attach a PNG, JPEG, WebP, GIF, PDF, Word, Word 97, Excel, Excel 97, CSV, TSV, Markdown, text file.' });
		expect((await send('Quote.pdf', 'not a pdf')).json()).toEqual({ message: 'Quote.pdf is not a PDF file.' });
		expect((await send('photo.png', '%PDF-1.7')).json()).toEqual({ message: 'photo.png is not a PNG file.' });
		expect((await send('big.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1024 * 1024)]))).json()).toEqual({ message: 'big.pdf is larger than 1 MB.' });
		expect((await send('notes.md', Buffer.from([0x23, 0x20, 0xc3, 0x28]))).json()).toEqual({ message: 'notes.md is not UTF-8 text.' });
		expect((await send('empty.txt', '')).statusCode).toBe(400);
		expect(await MediaFile.query().count()).toBe(0);
		expect(await readdir(root, { recursive: true }).then(entries => entries.filter(entry => entry.includes('.')))).toEqual([]);
	});

	it('keeps JSON routes on JSON', async () => {
		const refused = await server.inject({ method: 'POST', url: '/api/apps/files/notes', headers: { authorization: 'owner', 'content-type': 'application/octet-stream' }, payload: 'raw' });
		expect(refused.json()).toEqual({ message: 'Send JSON.' });
		expect((await server.inject({ method: 'POST', url: '/api/apps/files/notes', headers: { authorization: 'owner' }, payload: { text: 'hi' } })).json()).toEqual({ text: 'hi' });
		expect((await server.inject({ method: 'POST', url: '/api/apps/files/boxes/one/files', headers: { authorization: 'owner' }, payload: { text: 'hi' } })).json()).toEqual({ message: 'Send the file as application/octet-stream.' });
	});
});

describe('download routes', () => {
	/** Reads a file the way a viewer does. */
	const get = (url: string, actor = 'owner') => server.inject({ method: 'GET', url: `/api/apps/files/boxes/${url}`, headers: { authorization: actor } });

	it('sends the latest version by item id and one version by its own id, sandboxed', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.box', scopeId: 'one' });
		const first = await application.media.storeVisibleFile({ library, name: 'proto.html', contents: Buffer.from('<h1>One</h1>'), mimeType: 'text/html' });
		const second = await application.media.storeVersion({ item: first.item, stream: Readable.from(['<h1>Two</h1>']), meta: { conversation: 'C1', run: 'R1' } });
		const latest = await get(`one/files/${first.item.id}`);
		expect(latest.statusCode).toBe(200);
		expect(latest.body).toBe('<h1>Two</h1>');
		expect(latest.headers['content-type']).toBe('text/html; charset=utf-8');
		expect(latest.headers['content-security-policy']).toMatch(/^sandbox allow-scripts /);
		expect(latest.headers['x-content-type-options']).toBe('nosniff');
		expect(latest.headers['cache-control']).toBe('private, no-cache');
		const pinned = await get(`one/files/${first.file.id}?download`);
		expect(pinned.body).toBe('<h1>One</h1>');
		expect(pinned.headers['cache-control']).toContain('immutable');
		expect(pinned.headers['content-disposition']).toBe("attachment; filename*=UTF-8''proto.html");
		expect((await get(`one/files/${first.item.id}?about`)).json()).toMatchObject({ id: first.item.id, name: 'proto.html', mimeType: 'text/html', version: second.file.id, versions: [{ id: second.file.id, conversation: 'C1', run: 'R1' }, { id: first.file.id, conversation: null, run: null }] });
	});

	it('finds files only in the library the route allows', async () => {
		const other = await application.media.libraryFor({ scopeType: 'test.box', scopeId: 'two' });
		const stored = await application.media.storeVisibleFile({ library: other, name: 'a.txt', contents: Buffer.from('secret'), mimeType: 'text/plain' });
		expect((await get(`one/files/${stored.item.id}`)).statusCode).toBe(404);
		expect((await get(`two/files/${stored.item.id}`, 'stranger')).json()).toEqual({ message: 'Not your box.' });
		expect((await get('two/files/not-an-id')).statusCode).toBe(400);
		const plain = await get(`two/files/${stored.item.id}`);
		expect(plain.body).toBe('secret');
		expect(plain.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'self'; sandbox");
		expect(plain.headers['x-frame-options']).toBe('SAMEORIGIN');
	});
});
