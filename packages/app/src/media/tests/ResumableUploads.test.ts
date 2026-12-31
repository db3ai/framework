import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { MEDIA_UPLOAD_TYPES, ResumableUploadConflict, ResumableUploads } from '@db3.ai/app/media';

let directory: string;
const video = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypqt  '), Buffer.alloc(100, 1)]);

beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'db3-resumable-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

/** Two web processes sharing one directory. */
const processes = () => [new ResumableUploads(directory), new ResumableUploads(directory)] as const;

it('lets only one request at a time, in any process, hold an upload', async () => {
	const [one, two] = processes();
	const upload = await one.create({ owner: 'ada', scope: 's', name: 'clip.mov', length: video.length, maxBytes: 1024 });
	const release = await one.claim(upload.id);
	await expect(two.claim(upload.id)).rejects.toBeInstanceOf(ResumableUploadConflict);
	await release();
	const again = await two.claim(upload.id);
	await again();
});

it('takes over a claim left by a process that died', async () => {
	const [one, two] = processes();
	const upload = await one.create({ owner: 'ada', scope: 's', name: 'clip.mov', length: video.length, maxBytes: 1024 });
	await one.claim(upload.id);
	const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
	await utimes(join(directory, `${upload.id}.lock`), old, old);
	const release = await two.claim(upload.id);
	await release();
});

it('refuses a part sent from the wrong place, without appending it', async () => {
	const [one] = processes();
	const upload = await one.create({ owner: 'ada', scope: 's', name: 'clip.mov', length: video.length, maxBytes: 1024 });
	expect(await one.append(upload, 0, Readable.from([video.subarray(0, 20)]), MEDIA_UPLOAD_TYPES.mov)).toBe(20);
	await expect(one.append(upload, 0, Readable.from([video.subarray(0, 20)]), MEDIA_UPLOAD_TYPES.mov)).rejects.toBeInstanceOf(ResumableUploadConflict);
	expect((await one.find(upload.id, 'ada', 's'))!.offset).toBe(20);
});

it('reports a disk that cannot be written as a failed part instead of crashing', async () => {
	const [one] = processes();
	const upload = await one.create({ owner: 'ada', scope: 's', name: 'clip.mov', length: video.length, maxBytes: 1024 });
	// The part file becomes a directory, so writing to it fails while the request is still arriving.
	await rm(join(directory, `${upload.id}.part`));
	await mkdir(join(directory, `${upload.id}.part`));
	const slow = new PassThrough();
	setTimeout(() => slow.write(video.subarray(0, 10)), 20);
	setTimeout(() => slow.end(video.subarray(10, 20)), 60);
	const at = (await stat(join(directory, `${upload.id}.part`))).size;
	await expect(one.append({ ...upload, length: at + 100 }, at, slow, MEDIA_UPLOAD_TYPES.mov)).rejects.toThrow('could not be written');
});
