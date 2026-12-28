import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { notesFixtureBinaries, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [cloud, go, rust, ...extra] = process.argv.slice(2);
assert.ok(cloud && go && rust && extra.length === 0, 'Usage: node --import tsx contracts/test-notes-proxy-routes.mjs CLOUD_CHECKOUT GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-proxy-routes-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.format, 1);
const scratch = await mkdtemp(join(tmpdir(), 'db3-proxy-routes-'));

/** Executes route inspection through the normal Notes console, supplying configuration on standard input. */
function verifyProxyRoutes(edition) {
	for (const { name, lines, result } of fixture.cases) {
		const invocation = spawnSync(edition.command, [...edition.prefix, 'notes:proxy-routes'], {
			cwd: edition.cwd, input: lines.join('\n'), encoding: 'utf8', timeout: 15_000,
			env: { ...process.env, DATABASE_URL: '', DB3_TEST_DATABASE_URL: '' },
		});
		if (invocation.error) throw invocation.error;
		assert.equal(invocation.signal, null, edition.name);
		assert.equal(invocation.status, 0, `${edition.name} ${name} ${invocation.stderr}`);
		assert.deepEqual(JSON.parse(invocation.stdout), result, `${edition.name} ${name}`);
	}
}

/** Confirms the same Nginx configuration reaches the expected processes in the Cloud release graph. */
async function verifyCloudInventory() {
	const { proxyRoutes } = await import(pathToFileURL(resolve(cloud, 'apps/deployments/shared/proxyRoutes.ts')));
	const config = fixture.cases[0].lines.join('\n');
	assert.deepEqual(proxyRoutes(fixture.cloud.processes, [{ process: 'web', config }]), fixture.cloud.result);
}

try {
	await verifyCloudInventory();
	const binaries = notesFixtureBinaries(go, rust, scratch);
	const editions = [
		{ name: 'TypeScript', ...typescriptNotesProject() },
		{ name: 'Go', command: binaries.go, prefix: [], cwd: resolve(go) },
		{ name: 'Rust', command: binaries.rust, prefix: [], cwd: resolve(rust) },
	];
	for (const edition of editions) {
		await verifyCompatibilityCase('cloud.inspect-proxy-routes.v1', edition.name, () => verifyProxyRoutes(edition));
		console.log(`${edition.name} Notes matched all ${fixture.cases.length} proxy inventories and the shared Cloud input.`);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
