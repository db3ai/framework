import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { s3ListPage } from './loopback-s3.mjs';

export const listingFixture = JSON.parse(await readFile(new URL('fixtures/storage-listings-v1.json', import.meta.url), 'utf8'));
assert.equal(listingFixture.version, 1);

/** Populates a local folder with an empty file, a separate empty directory and a nested file. */
export async function prepareLocalListing(root) {
	for (const path of listingFixture.localDirectories) {
		await mkdir(join(root, path), { recursive: true });
	}
	for (const [path, bytes] of Object.entries(listingFixture.localFiles)) {
		const file = join(root, path);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, bytes);
	}
}

/** Returns a listing-only S3 response for the shared metadata cases. */
export function listingMetadataPage(bucket, prefix, search) {
	const filter = prefix + '/' + listingFixture.folder + '/';
	if (search.get('prefix') !== filter) return undefined;
	const metadata = new Map(listingFixture.remoteObjects.map(object => [prefix + '/' + object.path, object]));
	const objects = [...metadata].map(([key]) => [key, null]);
	const token = search.get('continuation-token');
	if (search.get('delimiter') === '/') {
		assert.equal(token, null);
		const directories = new Set();
		const immediate = objects.filter(([key]) => {
			const slash = key.indexOf('/', filter.length);
			if (slash < 0 || slash === key.length - 1) return true;
			directories.add(key.slice(0, slash + 1));
			return false;
		});
		return s3ListPage(bucket, filter, immediate, undefined, [...directories], metadata);
	}
	assert.ok(token === null || token === 'fixture-metadata-next');
	const page = token === null ? objects.slice(0, 2) : objects.slice(2);
	return s3ListPage(bucket, filter, page, token === null ? 'fixture-metadata-next' : undefined, [], metadata);
}

/** Projects the pinned TypeScript listing fields without substituting for absent metadata. */
export function listingRow(entry) {
	return {
		path: entry.path.replace(/\/$/, ''),
		directory: entry.isDirectory,
		...(entry.size === undefined ? {} : { size: entry.size }),
		...(entry.lastModified === undefined ? {} : { lastModifiedMs: new Date(entry.lastModified).getTime() }),
		...(entry.mimeType === undefined ? {} : { mimeType: entry.mimeType }),
	};
}

/** Verifies the complete row projection independently of provider traversal order. */
export function assertListingRows(rows, provider, deep) {
	const byPath = (left, right) => left.path.localeCompare(right.path);
	assert.deepEqual(rows.toSorted(byPath), listingFixture.expected[provider][deep ? 'deep' : 'shallow'].toSorted(byPath));
}

/** Exercises the public TypeScript listing in both shallow and recursive modes. */
export async function verifyStorageListings(disk, provider) {
	for (const deep of [false, true]) {
		const rows = (await disk.list(listingFixture.folder, { deep }).toArray(false)).map(listingRow);
		assertListingRows(rows, provider, deep);
	}
	if (provider === 'local') assert.equal(await disk.size(listingFixture.folder + '/empty.txt'), 0);
}
