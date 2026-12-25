import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Seeds host-owned files with exact modes and verifies the configured disk's copy and move operations. */
export async function verifyLocalCopyPermissions(root, fixture, { copy, move }) {
	if (process.platform === 'win32') return;
	assert.ok(fixture.copyPermissions.length > 0);
	for (const { name, mode, destinationMode } of fixture.copyPermissions) {
		const folder = 'permissions/' + name;
		const source = folder + '/source.json';
		const fresh = folder + '/new/copy.json';
		const replaced = folder + '/replace.json';
		const moved = folder + '/move.json';
		await mkdir(resolve(root, folder), { recursive: true });
		await writeFile(resolve(root, source), fixture.payload);
		await chmod(resolve(root, source), Number.parseInt(mode, 8));
		for (const path of [replaced, moved]) {
			await writeFile(resolve(root, path), fixture.previousPayload);
			await chmod(resolve(root, path), Number.parseInt(destinationMode, 8));
		}

		await copy(source, fresh);
		await copy(source, replaced);
		await verifyFile(root, source, fixture.payload, mode);
		await move(source, moved);
		await assert.rejects(stat(resolve(root, source)), { code: 'ENOENT' });
		for (const path of [fresh, replaced, moved]) await verifyFile(root, path, fixture.payload, mode);
	}
}

/** Checks that data and permission bits were published together at the destination. */
async function verifyFile(root, path, payload, mode) {
	const file = resolve(root, path);
	assert.equal(await readFile(file, 'utf8'), payload);
	assert.equal((await stat(file)).mode & 0o777, Number.parseInt(mode, 8), path + ' retained the wrong file permissions');
}
