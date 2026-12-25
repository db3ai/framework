import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { notesFixtureBinaries, typescriptNotesProject, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && extra.length === 0, 'Usage: node contracts/test-notes-local-time.mjs GO_CHECKOUT RUST_CHECKOUT');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-local-time-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.format, 1);
const scratch = await mkdtemp(join(tmpdir(), 'db3-local-time-'));

/** Runs the public console with a different host timezone and without any application database. */
function verifyLocalTimes(edition) {
	const { command, prefix, cwd, name } = edition;
	for (const { args, result } of fixture.cases) {
		const label = `${name} ${JSON.stringify(args)}`;
		const invoked = spawnSync(command, [...prefix, 'notes:resolve-local-time', ...args], {
			cwd, encoding: 'utf8', timeout: 15_000,
			env: { ...process.env, TZ: 'Pacific/Honolulu', DATABASE_URL: '', DB3_TEST_DATABASE_URL: '' },
		});
		if (invoked.error) throw invoked.error;
		assert.equal(invoked.signal, null, label);
		if (result === null) {
			assert.equal(invoked.status, 1, `${label} must reject the supplied schedule`);
			assert.equal(invoked.stdout.trim(), '', label);
			assert.ok(invoked.stderr.trim(), label);
		} else {
			assert.equal(invoked.status, 0, `${label} ${invoked.stderr}`);
			assert.deepEqual(JSON.parse(invoked.stdout), result, label);
		}
	}
}

try {
	const binaries = notesFixtureBinaries(go, rust, scratch);
	const editions = [
		{ name: 'TypeScript', ...typescriptNotesProject() },
		{ name: 'Go', command: binaries.go, prefix: [], cwd: resolve(go) },
		{ name: 'Rust', command: binaries.rust, prefix: [], cwd: resolve(rust) },
	];
	for (const edition of editions) {
		await verifyCompatibilityCase('workflows.resolve-local-time.v1', edition.name, () => verifyLocalTimes(edition));
		console.log(`${edition.name} Notes resolved and rejected the same ${fixture.cases.length} local schedule inputs.`);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
