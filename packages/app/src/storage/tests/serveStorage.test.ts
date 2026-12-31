import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Storage } from '..';
import { sliceBytes } from '../drivers/FlystorageDisk';
import { byteRange, serveStorage } from '../fastify';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'db3-serve-storage-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('serveStorage', () => {
	it('publishes a disk folder, answering Range requests with only those bytes so videos seek', async () => {
		const storage = new Storage({ default: 'media', disks: { media: { driver: 'local', root } } });
		const video = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 256));
		await storage.disk('media').put('site/videos/hero.mp4', video);
		await storage.disk('media').put('site/page.html', '<script>alert(1)</script>');
		await storage.disk('media').put('private.txt', 'not published');
		const server = Fastify();
		serveStorage(server, storage, { path: '/media', disk: 'media', folder: 'site' });

		const whole = await server.inject({ url: '/media/videos/hero.mp4' });
		expect(whole.statusCode).toBe(200);
		expect(whole.headers).toMatchObject({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': '1000' });
		expect(whole.rawPayload.equals(video)).toBe(true);
		const part = await server.inject({ url: '/media/videos/hero.mp4', headers: { range: 'bytes=10-19' } });
		expect(part.statusCode).toBe(206);
		expect(part.headers['content-range']).toBe('bytes 10-19/1000');
		expect(part.rawPayload.equals(video.subarray(10, 20))).toBe(true);
		const tail = await server.inject({ url: '/media/videos/hero.mp4', headers: { range: 'bytes=-5' } });
		expect(tail.rawPayload.equals(video.subarray(995))).toBe(true);
		expect((await server.inject({ url: '/media/videos/hero.mp4', headers: { range: 'bytes=2000-' } })).statusCode).toBe(416);
		// HTML is sent as data that can't run on the app's origin; nothing outside the folder is reachable.
		expect((await server.inject({ url: '/media/page.html' })).headers['content-security-policy']).toBe("default-src 'none'; sandbox");
		expect((await server.inject({ url: '/media/../private.txt' })).statusCode).toBe(404);
		expect((await server.inject({ url: '/media/%2e%2e/private.txt' })).statusCode).toBe(404);
		expect((await server.inject({ url: '/media/missing.mp4' })).statusCode).toBe(404);
		await server.close();
	});

	it('reads ranges the same way from drivers that can only stream the whole file', async () => {
		const chunks = [Buffer.from('abcd'), Buffer.from('efgh'), Buffer.from('ijkl')];
		const sliced: Buffer[] = [];
		for await (const chunk of Readable.from(chunks).pipe(sliceBytes({ start: 3, end: 8 }))) sliced.push(chunk);
		expect(Buffer.concat(sliced).toString()).toBe('defghi');
		expect(byteRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 });
		expect(byteRange('bytes=5-100', 10)).toEqual({ start: 5, end: 9 });
		expect(byteRange('bytes=0-1,5-6', 10)).toBeNull();
		expect(byteRange(undefined, 10)).toBeNull();
	});
});
