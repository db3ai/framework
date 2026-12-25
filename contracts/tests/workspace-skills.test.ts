import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
	installSkills, LocalCodingWorkspace, recoverSkillsInstallation, workspaceSkills, type AgentSkill, type SkillWorkspace,
} from '@db3.ai/app/ai';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/workspace-skills-v1.json', import.meta.url), 'utf8'));

test('workspace skills preserve file contents, cache identity, and the last complete snapshot', async t => {
	assert.equal(fixture.version, 1);
	const root = await mkdtemp(join(tmpdir(), 'db3-workspace-skill-contract-'));
	const checkout = join(root, 'checkout');
	const cache = join(root, 'cache');
	const local = new LocalCodingWorkspace(checkout);
	t.after(async () => {
		try {
			const cleanup = await new LocalCodingWorkspace(root).run('chmod -R u+w .', { timeoutMs: 5000 });
			assert.equal(cleanup.exitCode, 0, cleanup.stderr);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	await mkdir(checkout);
	for (const [path, body] of Object.entries(fixture.projectFiles)) await local.writeFile(path, body as string);

	const discovered = await workspaceSkills(local);
	assert.deepEqual(discovered.skills, [fixture.pathSkill]);
	assert.deepEqual(discovered.problems.map(problem => problem.split(':')[0]), [
		'.agents/skills/broken/SKILL.md', '.agents/skills/wrong-folder/SKILL.md',
	]);
	await assert.rejects(workspaceSkills(new LocalCodingWorkspace(checkout, 16)), /Incomplete workspace skill discovery/);

	const files: Record<string, string> = {
		...fixture.fileSkill.files,
		[fixture.largeFile.path]: fixture.largeFile.text.repeat(fixture.largeFile.repeat),
	};
	const fileSkill: AgentSkill = { ...fixture.fileSkill, files };
	const calls: string[] = [];
	let failPublish = false;
	const workspace: SkillWorkspace = {
		/** Records only operation names and can fail a publication after the files were staged. */
		run(command, options) {
			const operation = /^sh -s -- '([a-z]+)' /.exec(command)?.[1];
			assert.ok(operation);
			calls.push(operation);
			if (operation === 'publish' && failPublish) return Promise.reject(new Error('fixture refused publication'));
			return local.run(command, options);
		},
	};
	const [manifest, project] = await installSkills(workspace, [fileSkill, fixture.pathSkill], cache);
	assert.deepEqual(manifest, {
		name: fileSkill.name, description: fileSkill.description, path: join(cache, fileSkill.name, 'SKILL.md'),
	});
	assert.deepEqual(project, fixture.pathSkill);
	for (const [path, text] of Object.entries(files)) {
		const target = join(cache, fileSkill.name, path);
		assert.equal(await readFile(target, 'utf8'), text);
		const { mode } = await stat(target);
		assert.equal(mode & 0o222, 0);
		assert.equal(mode & 0o111, path.startsWith('scripts/') ? 0o111 : 0);
	}
	const version = (await readFile(join(cache, '.version'), 'utf8')).trim();
	assert.equal(version, fixture.expectedRevision);

	calls.length = 0;
	const reordered = { ...fileSkill, files: Object.fromEntries(Object.entries(files).reverse()) };
	await installSkills(workspace, [fixture.pathSkill, reordered], cache);
	assert.deepEqual(calls, ['probe']);

	const next = { ...fileSkill, files: { 'SKILL.md': files['SKILL.md']! + 'Updated.\n' } };
	calls.length = 0;
	await assert.rejects(installSkills(workspace, [{ ...next, files: { ...next.files, [fixture.invalidFile]: 'invalid' } }], cache), /unsafe file path/);
	assert.deepEqual(calls, []);

	failPublish = true;
	await assert.rejects(installSkills(workspace, [next], cache), /fixture refused publication/);
	assert.deepEqual((await readdir(root)).sort(), ['cache', 'checkout']);
	assert.equal((await readFile(join(cache, '.version'), 'utf8')).trim(), version);

	const guard = cache + '.db3-install';
	await mkdir(guard);
	await writeFile(join(guard, 'owner'), 'db3-skills-v1\n');
	await rename(cache, join(guard, 'previous'));
	await recoverSkillsInstallation(workspace, cache);
	assert.deepEqual((await readdir(root)).sort(), ['cache', 'checkout']);
	assert.equal((await readFile(join(cache, '.version'), 'utf8')).trim(), version);

	failPublish = false;
	await installSkills(workspace, [next], cache);
	await assert.rejects(stat(join(cache, fileSkill.name, 'scripts')), { code: 'ENOENT' });

	const unrelated = join(root, 'unrelated');
	await mkdir(unrelated);
	await writeFile(join(unrelated, 'owned.txt'), 'belongs to the app');
	await assert.rejects(installSkills(workspace, [next], unrelated), /must be empty or managed/);
	assert.equal(await readFile(join(unrelated, 'owned.txt'), 'utf8'), 'belongs to the app');
});
