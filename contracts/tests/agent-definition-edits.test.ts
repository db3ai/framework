import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentDefinitionConflictError, agentFiles, FileAgentDefinitionStore, readAgentDefinitionSync } from '@db3.ai/app/ai';

test('TypeScript file edits reject competing revisions and recover interrupted saves and removals', async () => {
	const fixture = JSON.parse(readFileSync(new URL('../fixtures/agent-edits-v1.json', import.meta.url), 'utf8'));
	const root = await mkdtemp(join(tmpdir(), 'db3-agent-edit-contract-'));
	const { name } = fixture;
	const directory = join(root, name);
	const state = join(root, '.db3', `${name}.json`);
	const guard = join(root, '.db3', `${name}.lock`);
	const store = new FileAgentDefinitionStore(root);
	const peer = new FileAgentDefinitionStore(root);
	try {
		const original = await store.write(fixture.original, { expectedRevision: null });
		await assert.rejects(() => peer.write(fixture.original, { expectedRevision: null }), AgentDefinitionConflictError);
		await writeFile(join(directory, 'maintainer-notes.txt'), fixture.unrelatedFile);
		const competing = await Promise.allSettled([
			store.write(fixture.updates[0], { expectedRevision: original.revision }),
			peer.write(fixture.updates[1], { expectedRevision: original.revision }),
		]);
		const winner = competing.findIndex(result => result.status === 'fulfilled');
		assert.ok(winner >= 0);
		const loser = competing[1 - winner]!;
		assert.equal(loser.status, 'rejected');
		assert.ok(loser.reason instanceof AgentDefinitionConflictError);
		const saved = agentFiles(fixture.updates[winner]);
		const json = await readFile(join(directory, 'agent.json'), 'utf8');
		const instructions = await readFile(join(directory, 'instructions.md'), 'utf8');
		assert.equal(json, saved.json);
		assert.equal(instructions, saved.instructions);
		assert.equal(await readFile(join(directory, 'maintainer-notes.txt'), 'utf8'), fixture.unrelatedFile);
		await assert.rejects(() => store.remove(name, original.revision), AgentDefinitionConflictError);

		// A process can halt after publishing its new revision and before clearing the guard.
		await mkdir(guard);
		assert.equal(await store.recover(name), true);
		assert.equal((await peer.read(name))?.revision, saved.revision);
		if (process.getuid && process.getuid() !== 0) {
			await chmod(directory, 0o555);
			try {
				await assert.rejects(() => peer.write(fixture.original, { expectedRevision: saved.revision }), { code: 'EACCES' });
				assert.equal((await store.read(name))?.revision, saved.revision);
				assert.equal(await store.recover(name), false);
			} finally {
				await chmod(directory, 0o755);
			}
		}

		/** Stages the on-disk snapshot an interrupted editor would leave before changing live files. */
		async function interrupt(id: string, before: { folder: boolean; definition: string | null; instructions: string | null } = { folder: true, definition: json, instructions }): Promise<void> {
			await mkdir(guard);
			await writeFile(state, JSON.stringify({ version: 1, id, before }));
		}
		await interrupt('interrupted-save');
		await writeFile(join(directory, 'instructions.md'), fixture.unpublishedInstructions);
		assert.equal((await peer.read(name))?.revision, saved.revision);
		assert.equal(readAgentDefinitionSync(root, name)?.instructions, instructions);
		await assert.rejects(() => peer.write(fixture.original, { expectedRevision: saved.revision }), AgentDefinitionConflictError);
		assert.equal(await store.recover(name), true);
		assert.equal(await readFile(join(directory, 'agent.json'), 'utf8'), json);
		assert.equal(await readFile(join(directory, 'instructions.md'), 'utf8'), instructions);
		assert.equal(await store.recover(name), false);

		await interrupt('interrupted-removal');
		await rename(directory, join(guard, 'removed'));
		assert.deepEqual((await peer.list()).map(agent => agent.revision), [saved.revision]);
		assert.equal(await store.recover(name), true);
		assert.equal(await readFile(join(directory, 'maintainer-notes.txt'), 'utf8'), fixture.unrelatedFile);
		await store.remove(name, saved.revision);
		assert.equal(await peer.read(name), null);
		assert.deepEqual(await peer.list(), []);
		await assert.rejects(() => peer.write(fixture.original, { expectedRevision: saved.revision }), AgentDefinitionConflictError);

		await interrupt('interrupted-creation', { folder: false, definition: null, instructions: null });
		await mkdir(directory);
		await writeFile(join(directory, 'instructions.md'), fixture.unpublishedInstructions);
		assert.equal(await peer.read(name), null);
		assert.equal(await store.recover(name), true);
		await assert.rejects(() => readFile(join(directory, 'instructions.md')), { code: 'ENOENT' });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
