import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentDefinitionConflictError, agentFiles, FileAgentDefinitionStore, readAgentDefinitionSync } from '@db3.ai/app/ai';
import { prepare, reportCompatibilityCase, verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [goPath, rustPath, ...extra] = process.argv.slice(2);
assert.ok(goPath && rustPath && !extra.length, 'Supply the Go and Rust Notes checkouts.');
const go = resolve(goPath);
const rust = resolve(rustPath);
const contracts = fileURLToPath(new URL('.', import.meta.url));
const packaged = Boolean(process.env.DB3_NOTES_TEST_TYPESCRIPT_APP);
const fixture = JSON.parse(await readFile(new URL('fixtures/agent-edits-v1.json', import.meta.url), 'utf8'));
const caseId = 'ai.agent-definition-edits.v1';
const root = await mkdtemp(join(tmpdir(), 'db3-agent-edit-interchange-'));
const env = { ...process.env, DB3_AGENT_EDIT_INTEROP_ROOT: root, DB3_CONTRACTS_DIR: contracts };

/** Requires real test passes from the Go store before the Rust editor can open its revision. */
function editWithGo() {
	const tests = ['TestDefinedAgentEditsContract', 'TestDefinedAgentEditInterchange'];
	const args = ['test', '-mod=readonly', '-json', '-count=1', './apps/notes', '-run', `^(${tests.join('|')})$`];
	const result = execFileSync(packaged ? 'sh' : 'go', packaged ? ['scripts/go.sh', ...args] : args,
		{ cwd: go, env, encoding: 'utf8', timeout: 180_000 });
	const passes = result.trim().split('\n').map(line => JSON.parse(line)).filter(event => event.Action === 'pass' && event.Test);
	assert.deepEqual(passes.map(event => event.Test).sort(), tests.toSorted());
}

/** Runs the Rust store contract and recovers the abandoned Go edit before committing its next revision. */
function editWithRust() {
	for (const test of ['shared_defined_agent_files_edit', 'shared_agent_edit_interchange']) {
		const result = execFileSync('cargo', ['test', '--locked', '-p', 'db3-demo', '--no-default-features',
			'--test', 'defined_agents', test, '--', '--exact', '--ignored'], { cwd: rust, env, encoding: 'utf8', timeout: 180_000 });
		assert.ok(result.includes(`test ${test} ... ok`), `Rust did not complete ${test}.`);
	}
}

try {
	reportCompatibilityCase(caseId, 'TypeScript', 'started');
	prepare('TypeScript agent definition edits', process.execPath, ['--import', 'tsx', '--test',
		join(contracts, 'tests/agent-definition-edits.test.ts')], resolve(contracts, '..'), env);
	const store = new FileAgentDefinitionStore(root);
	const created = await store.write(fixture.original, { expectedRevision: null });
	const folder = join(root, fixture.name);
	const notes = join(folder, 'maintainer-notes.txt');
	await writeFile(notes, fixture.unrelatedFile);
	await verifyCompatibilityCase(caseId, 'Go', async () => {
		editWithGo();
		assert.equal((await store.read(fixture.name))?.revision, agentFiles(fixture.updates[0]).revision);
	});
	const goSaved = agentFiles(fixture.updates[0]);
	// Reproduce the durable snapshot after an editor stops between the two file renames.
	await mkdir(join(root, '.db3', `${fixture.name}.lock`));
	await writeFile(join(root, '.db3', `${fixture.name}.json`), JSON.stringify({
		version: 1, id: 'interrupted-edit-between-editions',
		before: { folder: true, definition: goSaved.json, instructions: goSaved.instructions },
	}));
	await writeFile(join(folder, 'instructions.md'), fixture.unpublishedInstructions);
	const expected = agentFiles(fixture.updates[1]);
	await verifyCompatibilityCase(caseId, 'Rust', async () => {
		editWithRust();
		const saved = readAgentDefinitionSync(root, fixture.name);
		assert.equal(saved?.revision, expected.revision);
		assert.equal(saved?.instructions, expected.instructions);
		assert.equal(await readFile(notes, 'utf8'), fixture.unrelatedFile);
	});
	await assert.rejects(() => store.remove(fixture.name, created.revision), AgentDefinitionConflictError);
	await store.remove(fixture.name, expected.revision);
	assert.deepEqual(await store.list(), []);
	await assert.rejects(lstat(folder), { code: 'ENOENT' });
	reportCompatibilityCase(caseId, 'TypeScript', 'passed');
} finally {
	await rm(root, { recursive: true, force: true });
}
