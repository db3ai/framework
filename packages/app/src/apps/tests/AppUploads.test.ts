import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { App } from '@db3.ai/app/server';
import { defineSubApp, AppRouteError } from '@db3.ai/app/apps';
import { registerAppRoutes } from '@db3.ai/app/apps/fastify';
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES, VIDEO_UPLOAD_TYPES, MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { appRouteLink } from '@db3.ai/app/apps';
import { uploadFile } from '@db3.ai/app/media/upload-client';
import { Security } from '@db3.ai/app/security';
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
				types: [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES, ...VIDEO_UPLOAD_TYPES],
				maxBytes: 1024 * 1024,
				maxBytesByType: { mov: 4 * 1024 * 1024 },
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
		{
			method: 'POST', path: '/boxes/:box/raw', status: 201,
			upload: {
				types: 'any',
				maxBytes: 4096,
				async accept({ actor, fileName }) {
					if (actor.id !== 'owner') throw new AppRouteError(403, 'Not your box.');
					if (fileName === 'refused.bin') throw new AppRouteError(400, 'Not that one.');
				},
			},
			async handle({ body, fileName, params }) {
				const parts: Buffer[] = [];
				for await (const chunk of body as AsyncIterable<Buffer>) parts.push(chunk);
				const bytes = Buffer.concat(parts);
				kept.push({ box: params.box!, name: fileName!, bytes });
				return { name: fileName, size: bytes.length };
			},
		},
		{ method: 'POST', path: '/notes', handle: ({ body }) => body },
	],
});

/** What the raw route kept itself. */
let kept: { box: string; name: string; bytes: Buffer }[] = [];

/** Sends a file the way the browser does. */
function send(name: string, body: Buffer | string, actor = 'owner', url = '/api/apps/files/boxes/one/files') {
	return server.inject({ method: 'POST', url, headers: { authorization: actor, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name) }, payload: body });
}

beforeEach(async () => {
	kept = [];
	database = await createGeneratedTestDatabase('app_uploads');
	root = await mkdtemp(join(tmpdir(), 'db3-uploads-'));
	application = new App({ db: database.db, apps: { files }, storage: { default: 'local', disks: { local: { driver: 'local', root } } }, config: { security: { key: Security.generateKey() }, media: { uploads: { directory: join(root, 'parts') } } } });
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
	it('preserves the HTTP error response when access is refused before reading the upload', async () => {
		const origin = await server.listen({ host: '127.0.0.1', port: 0 });
		const response = await fetch(origin + '/api/apps/files/boxes/one/files', {
			method: 'POST', body: Buffer.alloc(128 * 1024),
			headers: { authorization: 'stranger', 'content-type': 'application/octet-stream', 'x-file-name': '%ZZ' },
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ message: 'Not your box.' });
		expect(await MediaFile.query().count()).toBe(0);
	});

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
		expect((await send('tool.exe', 'MZ')).json()).toEqual({ message: 'Attach a PNG, JPEG, WebP, GIF, PDF, Word, Word 97, Excel, Excel 97, CSV, TSV, Markdown, text, MP4, QuickTime, WebM file.' });
		expect((await send('Quote.pdf', 'not a pdf')).json()).toEqual({ message: 'Quote.pdf is not a PDF file.' });
		expect((await send('photo.png', '%PDF-1.7')).json()).toEqual({ message: 'photo.png is not a PNG file.' });
		expect((await send('big.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(1024 * 1024)]))).json()).toEqual({ message: 'big.pdf is larger than 1 MB.' });
		expect((await send('notes.md', Buffer.from([0x23, 0x20, 0xc3, 0x28]))).json()).toEqual({ message: 'notes.md is not UTF-8 text.' });
		expect((await send('empty.txt', '')).statusCode).toBe(400);
		expect(await MediaFile.query().count()).toBe(0);
		expect(await readdir(root, { recursive: true }).then(entries => entries.filter(entry => entry.includes('.')))).toEqual([]);
	});

	it('takes each kind up to its own size', async () => {
		const mov = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(2 * 1024 * 1024)]);
		const response = await send('Clip.MOV', mov);
		expect(response.statusCode).toBe(201);
		expect(response.json()).toMatchObject({ mimeType: 'video/quicktime', size: mov.length });
		expect((await send('clip.mp4', mov)).json()).toEqual({ message: 'clip.mp4 is larger than 1 MB.' });
		expect((await send('clip.webm', 'not a webm')).json()).toEqual({ message: 'clip.webm is not a WebM file.' });
	});

	it('keeps JSON routes on JSON', async () => {
		const refused = await server.inject({ method: 'POST', url: '/api/apps/files/notes', headers: { authorization: 'owner', 'content-type': 'application/octet-stream' }, payload: 'raw' });
		expect(refused.json()).toEqual({ message: 'Send JSON.' });
		expect((await server.inject({ method: 'POST', url: '/api/apps/files/notes', headers: { authorization: 'owner' }, payload: { text: 'hi' } })).json()).toEqual({ text: 'hi' });
		expect((await server.inject({ method: 'POST', url: '/api/apps/files/boxes/one/files', headers: { authorization: 'owner' }, payload: { text: 'hi' } })).json()).toEqual({ message: 'Send the file as application/octet-stream.' });
	});
});

describe('resumable uploads', () => {
	const url = '/api/apps/files/boxes/one/files';
	const tus = { 'tus-resumable': '1.0.0' };
	/** Starts an upload of `length` bytes. */
	const start = (name: string, length: number, actor = 'owner') => server.inject({ method: 'POST', url, headers: { ...tus, authorization: actor, 'upload-length': String(length), 'x-file-name': encodeURIComponent(name) } });
	/** Sends one part. */
	const part = (location: string, offset: number, bytes: Buffer, actor = 'owner') => server.inject({ method: 'PATCH', url: location, headers: { ...tus, authorization: actor, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) }, payload: bytes });
	/** How much of an upload arrived. */
	const head = (location: string, actor = 'owner') => server.inject({ method: 'HEAD', url: location, headers: { ...tus, authorization: actor } });
	const video = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(3000, 7)]);

	it('takes a file in parts, resumes where it stands and answers what the route answers', async () => {
		const started = await start('Holiday.mov', video.length);
		expect(started.statusCode).toBe(201);
		expect(started.headers['tus-resumable']).toBe('1.0.0');
		const location = String(started.headers.location);
		expect(location).toMatch(/^\/api\/apps\/files\/boxes\/one\/files\/[0-9a-f]{32}$/);
		const first = await part(location, 0, video.subarray(0, 1000));
		expect(first.statusCode).toBe(204);
		expect(first.headers['upload-offset']).toBe('1000');
		// A part sent from the wrong place is refused; the client asks where the upload stands.
		expect((await part(location, 0, video.subarray(0, 1000))).statusCode).toBe(409);
		expect((await head(location)).headers['upload-offset']).toBe('1000');
		expect((await head(location, 'stranger')).statusCode).toBe(404);
		expect((await part(location, 1000, video.subarray(1000, 2000), 'stranger')).statusCode).toBe(404);
		expect((await part(location, 1000, video.subarray(1000, 2000))).headers['upload-offset']).toBe('2000');
		const last = await part(location, 2000, video.subarray(2000));
		expect(last.statusCode).toBe(201);
		expect(last.json()).toMatchObject({ name: 'Holiday.mov', mimeType: 'video/quicktime', size: video.length });
		expect((await application.media.readFile(last.json().id)).equals(video)).toBe(true);
		// The answer is kept, so a client that lost it can send the last part again.
		const again = await part(location, video.length, Buffer.alloc(0));
		expect(again.json()).toEqual(last.json());
		expect(await MediaFile.query().count()).toBe(1);
	});

	it('recovers a committed file when the process stopped before saving the upload response', async () => {
		const location = String((await start('Holiday.mov', video.length)).headers.location);
		const stage = join(root, 'parts', location.split('/').at(-1)!);
		const pending = await readFile(stage + '.json');
		const first = await part(location, 0, video);
		expect(first.statusCode).toBe(201);
		// Restore the exact on-disk state after the media commit and before the staging receipt.
		await writeFile(stage + '.part', video);
		await writeFile(stage + '.json', pending);
		const replay = await part(location, video.length, Buffer.alloc(0));
		expect(replay.statusCode).toBe(201);
		expect(replay.json()).toEqual(first.json());
		expect(await MediaFile.query().count()).toBe(1);
		expect(await MediaItem.where({ type: 'file' }).count()).toBe(1);
	});

	it('refuses the wrong caller, kind, size or bytes before the rest is sent', async () => {
		expect((await start('Holiday.mov', 10, 'stranger')).json()).toEqual({ message: 'Not your box.' });
		expect((await start('tool.exe', 10)).statusCode).toBe(400);
		expect((await start('clip.mp4', 2 * 1024 * 1024)).json()).toEqual({ message: 'clip.mp4 is larger than 1 MB.' });
		const renamed = String((await start('clip.mp4', 3000)).headers.location);
		expect((await part(renamed, 0, Buffer.from('%PDF-1.7 this is not a video'))).json()).toEqual({ message: 'clip.mp4 is not a MP4 file.' });
		expect((await head(renamed)).statusCode).toBe(404);
		const long = String((await start('clip.mp4', 100)).headers.location);
		expect((await part(long, 0, Buffer.concat([video.subarray(0, 12), Buffer.alloc(200)]))).json()).toEqual({ message: 'clip.mp4 is longer than the size it was started with.' });
		expect(await MediaFile.query().count()).toBe(0);
	});

	it('uploads from the browser client in parts, carrying on after a dropped part', async () => {
		const address = await server.listen({ port: 0, host: '127.0.0.1' });
		const big = Buffer.concat([video, Buffer.alloc(300 * 1024, 3)]);
		let dropped = false;
		const progress: number[] = [];
		/** The page's fetch, signed in, losing the second part once. */
		const flaky = async (input: string, init?: RequestInit) => {
			if (init?.method === 'PATCH' && init.headers && (init.headers as Record<string, string>)['Upload-Offset'] !== '0' && !dropped) { dropped = true; throw new TypeError('Failed to fetch'); }
			return fetch(new URL(input, address), { ...init, headers: { ...init?.headers as Record<string, string>, authorization: 'owner' } });
		};
		const stored = await uploadFile<{ id: string; size: number }>(url, new File([big], 'Holiday.mov'), { partBytes: 100 * 1024, fetch: flaky, onProgress: sent => progress.push(sent), retries: 3 });
		expect(dropped).toBe(true);
		expect(stored.size).toBe(big.length);
		expect(progress.at(-1)).toBe(big.length);
		expect((await application.media.readFile(stored.id)).equals(big)).toBe(true);
	}, 20_000);

	it('answers 409 while another request holds the upload, such as one still storing the last part', async () => {
		const location = String((await start('Holiday.mov', video.length)).headers.location);
		const release = await application.media.resumableUploads.claim(location.split('/').at(-1)!);
		const busy = await part(location, 0, video);
		expect(busy.statusCode).toBe(409);
		await release();
		expect((await part(location, 0, video)).statusCode).toBe(201);
		expect(await MediaFile.query().count()).toBe(1);
	});

	it('cancels an upload', async () => {
		const location = String((await start('Holiday.mov', video.length)).headers.location);
		await part(location, 0, video.subarray(0, 500));
		expect((await server.inject({ method: 'DELETE', url: location, headers: { ...tus, authorization: 'owner' } })).statusCode).toBe(204);
		expect((await head(location)).statusCode).toBe(404);
		expect(await readdir(join(root, 'parts'))).toEqual([]);
	});

	it('leaves the route\'s own paths alone without the tus header', async () => {
		const location = String((await start('Holiday.mov', video.length)).headers.location);
		const plain = await server.inject({ method: 'PATCH', url: location, headers: { authorization: 'owner', 'content-type': 'application/offset+octet-stream' }, payload: video });
		expect(plain.statusCode).toBe(404);
	});
});

describe('upload routes that keep files themselves', () => {
	const url = '/api/apps/files/boxes/one/raw';
	const tus = { 'tus-resumable': '1.0.0' };
	const bytes = Buffer.from(Array.from({ length: 3000 }, (_, index) => index % 251));

	it('hands any kind of file to the route as one stream, in one request or in parts', async () => {
		const single = await send('backup.tar.zst', bytes, 'owner', url);
		expect(single.statusCode).toBe(201);
		expect(single.json()).toEqual({ name: 'backup.tar.zst', size: 3000 });
		const started = await server.inject({ method: 'POST', url, headers: { ...tus, authorization: 'owner', 'upload-length': '3000', 'x-file-name': encodeURIComponent('Clip one.bin') } });
		const location = String(started.headers.location);
		expect((await server.inject({ method: 'PATCH', url: location, headers: { ...tus, authorization: 'owner', 'content-type': 'application/offset+octet-stream', 'upload-offset': '0' }, payload: bytes.subarray(0, 1000) })).statusCode).toBe(204);
		expect(kept).toHaveLength(1);
		const last = await server.inject({ method: 'PATCH', url: location, headers: { ...tus, authorization: 'owner', 'content-type': 'application/offset+octet-stream', 'upload-offset': '1000' }, payload: bytes.subarray(1000) });
		expect(last.json()).toEqual({ name: 'Clip one.bin', size: 3000 });
		expect(kept.map(file => [file.name, file.bytes.equals(bytes)])).toEqual([['backup.tar.zst', true], ['Clip one.bin', true]]);
	});

	it('lets the route refuse before any bytes, and stops a file past the size', async () => {
		expect((await send('a.bin', bytes, 'stranger', url)).json()).toEqual({ message: 'Not your box.' });
		expect((await send('refused.bin', bytes, 'owner', url)).json()).toEqual({ message: 'Not that one.' });
		expect((await server.inject({ method: 'POST', url, headers: { ...tus, authorization: 'owner', 'upload-length': '3000', 'x-file-name': 'refused.bin' } })).json()).toEqual({ message: 'Not that one.' });
		expect((await server.inject({ method: 'POST', url, headers: { ...tus, authorization: 'owner', 'upload-length': '5000', 'x-file-name': 'big.bin' } })).statusCode).toBe(400);
		expect((await send('big.bin', Buffer.alloc(5000), 'owner', url)).statusCode).toBe(400);
		expect(kept).toEqual([]);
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

	it('sends part of a file for a Range request, so a video seeks', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.box', scopeId: 'one' });
		const stored = await application.media.storeVisibleFile({ library, name: 'clip.mp4', contents: Buffer.from('0123456789'), mimeType: 'video/mp4' });
		const part = await server.inject({ method: 'GET', url: `/api/apps/files/boxes/one/files/${stored.item.id}`, headers: { authorization: 'owner', range: 'bytes=2-5' } });
		expect(part.statusCode).toBe(206);
		expect(part.body).toBe('2345');
		expect(part.headers).toMatchObject({ 'content-range': 'bytes 2-5/10', 'content-length': '4', 'accept-ranges': 'bytes', 'content-type': 'video/mp4' });
		expect((await server.inject({ method: 'GET', url: `/api/apps/files/boxes/one/files/${stored.item.id}`, headers: { authorization: 'owner', range: 'bytes=20-' } })).statusCode).toBe(416);
	});

	it('sends a file to a short-lived signed link without signing in, only for that path', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.box', scopeId: 'one' });
		const stored = await application.media.storeVisibleFile({ library, name: 'clip.txt', contents: Buffer.from('frames'), mimeType: 'text/plain' });
		const link = appRouteLink({ appId: 'files', path: `/boxes/one/files/${stored.item.id}`, actor: 'owner' });
		expect(link).toMatch(/^\/api\/apps\/files\/boxes\/one\/files\/[0-9A-Z]{26}\?link=/);
		const fetched = await server.inject({ method: 'GET', url: link });
		expect(fetched.statusCode).toBe(200);
		expect(fetched.body).toBe('frames');
		// The same token for another path, a changed token or an actor without access is refused.
		const token = link.split('?link=')[1]!;
		expect((await server.inject({ method: 'GET', url: `/api/apps/files/boxes/two/files/${stored.item.id}?link=${token}` })).statusCode).not.toBe(200);
		expect((await server.inject({ method: 'GET', url: `${link}x` })).statusCode).not.toBe(200);
		const stranger = appRouteLink({ appId: 'files', path: `/boxes/one/files/${stored.item.id}`, actor: 'stranger' });
		expect((await server.inject({ method: 'GET', url: stranger })).json()).toEqual({ message: 'Not your box.' });
		const expired = appRouteLink({ appId: 'files', path: `/boxes/one/files/${stored.item.id}`, actor: 'owner', expiresInMs: -1 });
		expect((await server.inject({ method: 'GET', url: expired })).statusCode).not.toBe(200);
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
