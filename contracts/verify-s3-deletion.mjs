import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

export const deletion = JSON.parse(await readFile(new URL('fixtures/storage-s3-delete-v1.json', import.meta.url), 'utf8'));
assert.equal(deletion.version, 1);

/** Supplies per-key failures and records the actual requests and bytes seen by the provider. */
export function observeS3Deletion(prefix) {
	const cases = new Map(deletion.cases.map(test => [prefix + '/' + test.path, test.attempts]));
	const cleanup = prefix + '/' + deletion.goCleanup.path;
	const requests = new Map();
	const reads = new Map();
	const payload = Buffer.from(deletion.payload);

	/** Seeds retained exports before running one edition's deletion operations. */
	function seed(provider) {
		for (const [key, attempts] of cases) {
			if (attempts[0].present) provider.objects.set(key, payload);
		}
	}

	/** Refuses the prescribed operation before the provider can modify its stored objects. */
	function objectFailure({ key, method, bytes }) {
		if (!cases.has(key) && key !== cleanup) return;
		if (!requests.has(key)) requests.set(key, []);
		requests.get(key).push(method);
		if (!reads.has(key)) reads.set(key, []);
		const head = reads.get(key);
		if (method === 'HEAD') head.push(bytes);
		const attempt = cases.get(key)?.[head.length - 1];
		const status = key === cleanup && method === 'DELETE' ? deletion.goCleanup.status :
			attempt?.fail === method ? attempt.status : undefined;
		if (status) {
			const code = status === 403 ? 'AccessDenied' : 'NoSuchKey';
			return { status, body: '<Error><Code>' + code + '</Code></Error>' };
		}
	}

	/** Requires each reply to follow the prescribed request sequence and preserve refused deletions. */
	function verify(provider, goCleanup = false) {
		for (const [key, attempts] of cases) {
			assert.deepEqual(requests.get(key), attempts.flatMap(({ fail }) => fail === 'HEAD' ? ['HEAD'] : ['HEAD', 'DELETE']), key);
			assert.deepEqual(reads.get(key), attempts.map(({ present }) => present ? payload : undefined), key);
			assert.equal(provider.objects.has(key), false, key);
		}
		assert.deepEqual(requests.get(cleanup), goCleanup ? ['DELETE'] : undefined);
		requests.clear();
		reads.clear();
	}

	return { seed, objectFailure, verify };
}
