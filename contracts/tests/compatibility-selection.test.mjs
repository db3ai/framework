import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { casesForChanges, describeChanges } from '../compatibility-changes.mjs';

const catalogue = [
	{ name: 'requests', catalogue: { path: 'contracts/fixtures/requests-cases-v1.json' }, cases: [
		{ id: 'requests.url.v1', runner: 'test-url.mjs' },
		{ id: 'requests.notes.v1', runner: 'test-notes.mjs' },
	] },
	{ name: 'data', catalogue: { path: 'contracts/fixtures/data-cases-v1.json' }, cases: [
		{ id: 'data.field-settings.v1', runner: 'test-field-settings.mjs', requires: 'cloud-checkout' },
		{ id: 'data.console.v1', runner: 'test-console.mjs' },
	] },
	{ name: 'auth', catalogue: { path: 'contracts/fixtures/auth-cases-v1.json' }, cases: [
		{ id: 'auth.notes.v1', runner: 'test-notes.mjs' },
	] },
	{ name: 'cloud', catalogue: { path: 'contracts/fixtures/cloud-cases-v1.json' }, cases: [
		{ id: 'cloud.notes.v1', runner: 'test-cloud.mjs' },
	] },
];
const all = catalogue.flatMap(suite => suite.cases.map(item => item.id));

test('changes select all cases for a runner and the full scope for a shared input', () => {
	assert.deepEqual(casesForChanges(catalogue, ['typescript:contracts/test-notes.mjs']),
		['requests.notes.v1', 'auth.notes.v1']);
	assert.deepEqual(casesForChanges(catalogue, [
		'cloud:workspaces/studio/sandbox/check.mjs', 'typescript:contracts/fixtures/requests-cases-v1.json',
	]), ['requests.url.v1', 'requests.notes.v1', 'cloud.notes.v1']);
	assert.deepEqual(casesForChanges(catalogue, ['cloud:apps/deployments/server/database.mjs']),
		['data.field-settings.v1', 'cloud.notes.v1']);
	assert.deepEqual(casesForChanges(catalogue, ['typescript:contracts/notes-process-fixture.mjs']), all);
	assert.deepEqual(casesForChanges(catalogue, ['go:go.mod']), all);
	assert.deepEqual(casesForChanges(catalogue, ['rust:packages/app/src/auth/mod.rs']), all);
	assert.deepEqual(casesForChanges(catalogue, []), []);
});

test('a base records staged, working, renamed and untracked files with immutable Git identities', async () => {
	const root = await mkdtemp(join(tmpdir(), 'db3-compatibility-changes-'));
	/** Runs Git in the disposable comparison repository with test-only commit identity. */
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	try {
		git('init', '--quiet');
		await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
		await writeFile(join(root, 'old name'), 'shared\n');
		await writeFile(join(root, 'staged'), 'shared\n');
		await writeFile(join(root, 'working'), 'shared\n');
		git('add', '.');
		git('-c', 'user.name=Contract fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
			'commit', '--quiet', '-m', 'Record test baseline');
		const revision = git('rev-parse', 'HEAD');
		assert.deepEqual(await describeChanges({ base: ['typescript:HEAD'] }, { typescript: root }), {
			bases: { typescript: { base: revision, revision } }, files: [],
		});
		await rename(join(root, 'old name'), join(root, 'new name'));
		await writeFile(join(root, 'staged'), 'candidate\n');
		git('add', '--all');
		await writeFile(join(root, 'working'), 'candidate\n');
		await writeFile(join(root, 'new:fixture'), 'candidate\n');
		await writeFile(join(root, 'ignored.txt'), 'discarded\n');
		assert.deepEqual(await describeChanges({
			base: ['typescript:HEAD'], change: ['go:url/url.go', 'typescript:new:fixture'],
		}, { typescript: root }), {
			bases: { typescript: { base: revision, revision } },
			files: ['go:url/url.go', 'typescript:new name', 'typescript:new:fixture', 'typescript:old name',
				'typescript:staged', 'typescript:working'],
		});
		const exportRoot = join(root, 'export');
		await mkdir(exportRoot);
		await assert.rejects(describeChanges({ base: ['go:HEAD'] }, { go: exportRoot }), /source export/);
		await assert.rejects(describeChanges({ change: ['rust:../Cargo.toml'] }, {}), /edition-relative/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
