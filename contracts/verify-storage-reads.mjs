import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { bounded } from './notes-process-fixture.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/storage-reads-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const { files, remote } = fixture;
const prefixBytes = Buffer.from(remote.prefix);

/** Writes and reads actual objects through the shared binary and text contract. */
export async function verifyStorageReads(disk, { readStorageBytes, StorageReadLimitError }) {
	for (const sample of files) {
		const bytes = Buffer.concat(sample.chunks.map(chunk => Buffer.from(chunk)));
		await disk.put(sample.path, bytes);
		try {
			assert.deepEqual(await disk.get(sample.path), bytes);
			assert.deepEqual(await disk.readToBuffer(sample.path), bytes);
			assert.deepEqual(Buffer.from(await disk.readToUint8Array(sample.path)), bytes);
			assert.deepEqual(await readStorageBytes(disk, sample.path, bytes.length), bytes);
			assert.equal(await disk.readToString(sample.path), sample.text);
			for (const [encoding, expected] of Object.entries(sample.encodings)) {
				assert.equal(await disk.getText(sample.path, encoding), expected, sample.path + ' ' + encoding);
			}
			if (bytes.length) {
				await assert.rejects(() => readStorageBytes(disk, sample.path, bytes.length - 1), StorageReadLimitError);
				await assert.rejects(() => disk.getText(sample.path, fixture.invalidEncoding), { code: 'ERR_UNKNOWN_ENCODING' });
			}
		} finally {
			assert.equal(await disk.delete(sample.path), true);
		}
	}
}

/** Verifies progress before EOF, immediate overflow and a failed short response. */
export async function verifyRemoteStorageReads(disk, { readStorageBytes, StorageReadLimitError }) {
	/** Reads the available prefix and ends the owned response by dropping the stream. */
	async function readPrefix() {
		const chunks = [];
		let size = 0;
		for await (const chunk of await disk.read(remote.stream)) {
			chunks.push(chunk);
			size += chunk.length;
			if (size >= prefixBytes.length) break;
		}
		assert.deepEqual(Buffer.concat(chunks), prefixBytes);
	}
	await bounded(readPrefix(), 5_000, 'incremental TypeScript S3 read');
	await bounded(assert.rejects(() => readStorageBytes(disk, remote.overflow, remote.maxBytes), StorageReadLimitError),
		5_000, 'bounded TypeScript S3 read');
	await bounded(assert.rejects(() => readStorageBytes(disk, remote.truncated, remote.reportedBytes)),
		5_000, 'truncated TypeScript S3 read');
}

/** Responds in pieces and records when a consumer releases an unfinished response. */
export function observeS3Reads(prefix) {
	const name = file => prefix + '/' + file;
	const held = new Set([name(remote.stream), name(remote.overflow)]);
	const filesByKey = new Map(files.map(file => [name(file.path), file]));
	const releases = new Map();
	return {
		/** Serves the fixture's stored bytes or a deliberately incomplete HTTP body. */
		async objectRead({ key, bytes, reply }) {
			if (held.has(key) || key === name(remote.truncated)) {
				reply.setHeader('Content-Length', remote.reportedBytes);
				reply.setHeader('Connection', 'close');
				if (held.has(key)) {
					const { promise, resolve } = Promise.withResolvers();
					releases.set(key, promise);
					reply.once('close', () => resolve(!reply.writableEnded));
					reply.write(prefixBytes);
				} else reply.end(prefixBytes);
				return true;
			}
			const sample = filesByKey.get(key);
			if (!bytes || !sample || sample.chunks.length < 2) return false;
			assert.deepEqual(bytes, Buffer.concat(sample.chunks.map(chunk => Buffer.from(chunk))));
			reply.setHeader('Content-Length', bytes.length);
			let offset = 0;
			for (const chunk of sample.chunks) {
				const end = offset + chunk.length;
				reply.write(bytes.subarray(offset, end));
				offset = end;
				await setImmediate();
			}
			reply.end();
			return true;
		},
		/** Requires the client to close both responses before the fixture completes either body. */
		async verify() {
			for (const key of held) {
				assert.ok(releases.has(key), 'Missing remote read for ' + key);
				assert.equal(await bounded(releases.get(key), 5_000, key), true);
			}
			releases.clear();
		},
	};
}
