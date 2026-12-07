import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LocalCodingWorkspace, SkillFormatError, builtInSkills, installSkills, mergeSkills, parseSkill, skillFromFiles, skillInstructions, skillTools, workspaceSkills, type AgentSkill } from '@db3.ai/app/ai';

const run = promisify(execFile);
let root: string;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'db3-skills-')); });
afterEach(async () => { await run('chmod', ['-R', 'u+w', root]); await rm(root, { recursive: true, force: true }); });

/** Calls the skill_open tool the way the SDK does. */
async function open(tools: ReturnType<typeof skillTools>, input: { name: string; file: string | null }): Promise<unknown> {
	const tool = tools[0] as unknown as { invoke: (context: unknown, input: string) => Promise<unknown> };
	return tool.invoke({}, JSON.stringify(input));
}

describe('Skill format', () => {
	it('reads plain, quoted and folded frontmatter and ignores other keys', () => {
		expect(parseSkill('---\nname: forms\ndescription: Designing forms.\nlicense: MIT\n---\n# Forms\nBody', 'forms')).toEqual({ name: 'forms', description: 'Designing forms.', body: '# Forms\nBody' });
		expect(parseSkill('---\nname: "a-b"\ndescription: \'It\'\'s quoted\'\n---\n').description).toBe("It's quoted");
		expect(parseSkill('---\nname: long\ndescription: >\n  First line\n  second line.\nmetadata:\n  owner: db3\n---\nx').description).toBe('First line second line.');
	});

	it('refuses a missing frontmatter, a bad name, a name that differs from its folder and a missing description', () => {
		expect(() => parseSkill('# No frontmatter')).toThrow(SkillFormatError);
		expect(() => parseSkill('---\nname: Bad_Name\ndescription: x\n---\n')).toThrow(/lowercase/);
		expect(() => parseSkill('---\nname: forms\ndescription: x\n---\n', 'charts')).toThrow(/match its folder/);
		expect(() => parseSkill('---\nname: forms\n---\n')).toThrow(/description/);
		expect(() => skillFromFiles('forms', { 'notes.md': 'x' })).toThrow(/no SKILL.md/);
	});

	it('lets a more specific source replace a skill with the same name', () => {
		const merged = mergeSkills([{ name: 'forms', description: 'built-in' }, { name: 'charts', description: 'built-in' }], [{ name: 'forms', description: 'app', path: '.agents/skills/forms/SKILL.md' }]);
		expect(merged.map(skill => [skill.name, skill.description])).toEqual([['charts', 'built-in'], ['forms', 'app']]);
	});
});

describe('Built-in skills', () => {
	it('all follow the format, and the bundled module matches packages/app/skills', async () => {
		const skills = builtInSkills();
		expect(skills.map(skill => skill.name)).toEqual(expect.arrayContaining(['db3-cloud', 'db3-framework', 'design-basics', 'design-direction', 'design-system-plain-css', 'design-system-getdom']));
		for (const skill of skills) expect(skill.files!['SKILL.md']).toContain(`name: ${skill.name}`);
		const script = fileURLToPath(new URL('../../../../../scripts/build-skills.mjs', import.meta.url));
		await expect(run(process.execPath, [script, '--check'])).resolves.toBeDefined();
	});
});

describe('Listing and opening skills', () => {
	const skills: AgentSkill[] = [
		{ name: 'forms', description: 'Designing forms.', files: { 'SKILL.md': '---\nname: forms\ndescription: Designing forms.\n---\nUse labels.', 'references/errors.md': 'Say what to do.' } },
		{ name: 'house-style', description: 'Our look.', path: '/workspace/.skills/house-style/SKILL.md' },
	];

	it('lists each skill by description, with a path for shell agents and skill_open for the rest', () => {
		const text = skillInstructions(skills);
		expect(text).toContain('- forms: Designing forms.\n');
		expect(text).toContain('- house-style: Our look. (/workspace/.skills/house-style/SKILL.md)');
		expect(text).toContain('read its SKILL.md at the path shown');
		expect(text).toContain('call skill_open');
		expect(skillTools([skills[1]!])).toEqual([]);
	});

	it('skill_open returns SKILL.md, a referenced file, or says what exists', async () => {
		const tools = skillTools(skills);
		expect(await open(tools, { name: 'forms', file: null })).toMatchObject({ name: 'forms', file: 'SKILL.md', content: expect.stringContaining('Use labels.') });
		expect(await open(tools, { name: 'forms', file: 'references/errors.md' })).toMatchObject({ content: 'Say what to do.' });
		expect(await open(tools, { name: 'forms', file: '../secret' })).toMatchObject({ error: expect.stringContaining('It has: SKILL.md, references/errors.md') });
		expect(await open(tools, { name: 'house-style', file: null })).toMatchObject({ error: expect.stringContaining('No skill') });
	});
});

describe('Skills in a coding workspace', () => {
	it('copies skills read-only once per version and returns their paths', async () => {
		const workspace = new LocalCodingWorkspace(join(root, 'app'));
		await mkdir(workspace.root);
		const directory = join(root, '.skills');
		const skills: AgentSkill[] = [{ name: 'forms', description: 'Designing forms.', files: { 'SKILL.md': '---\nname: forms\ndescription: Designing forms.\n---\nUse labels.', 'scripts/check.sh': '#!/bin/sh\necho ok\n' } }];

		const installed = await installSkills(workspace, skills, directory);
		expect(installed).toEqual([{ name: 'forms', description: 'Designing forms.', path: `${directory}/forms/SKILL.md` }]);
		expect(await readFile(`${directory}/forms/SKILL.md`, 'utf8')).toContain('Use labels.');
		expect((await run(`${directory}/forms/scripts/check.sh`)).stdout).toBe('ok\n');
		expect((await stat(`${directory}/forms/SKILL.md`)).mode & 0o222).toBe(0);

		const version = await readFile(`${directory}/.version`, 'utf8');
		await installSkills(workspace, skills, directory);
		expect(await readFile(`${directory}/.version`, 'utf8')).toBe(version);
		await installSkills(workspace, [{ ...skills[0]!, files: { 'SKILL.md': '---\nname: forms\ndescription: Designing forms.\n---\nNew text.' } }], directory);
		expect(await readFile(`${directory}/forms/SKILL.md`, 'utf8')).toContain('New text.');
		await expect(readFile(`${directory}/forms/scripts/check.sh`)).rejects.toThrow();
		await expect(installSkills(workspace, [{ name: '../escaped', description: 'x', files: { 'SKILL.md': 'x' } }], directory)).rejects.toThrow(SkillFormatError);
		await expect(installSkills(workspace, [{ name: 'a;touch b', description: 'x', files: { 'SKILL.md': 'x' } }], directory)).rejects.toThrow(/lowercase/);
		expect(await readFile(`${directory}/forms/SKILL.md`, 'utf8')).toContain('New text.');
	});

	it('finds the app\'s own skills and reports folders that do not follow the format', async () => {
		const workspace = new LocalCodingWorkspace(root);
		await mkdir(join(root, '.agents/skills/house-style'), { recursive: true });
		await mkdir(join(root, '.agents/skills/broken'), { recursive: true });
		await writeFile(join(root, '.agents/skills/house-style/SKILL.md'), '---\nname: house-style\ndescription: Our colours and tone.\n---\nBody');
		await writeFile(join(root, '.agents/skills/broken/SKILL.md'), 'no frontmatter');

		const found = await workspaceSkills(workspace);
		expect(found.skills).toEqual([{ name: 'house-style', description: 'Our colours and tone.', path: '.agents/skills/house-style/SKILL.md' }]);
		expect(found.problems).toEqual([expect.stringContaining('.agents/skills/broken/SKILL.md: SKILL.md must start with frontmatter')]);
		expect(await workspaceSkills(new LocalCodingWorkspace(join(root, '.agents')))).toEqual({ skills: [], problems: [] });
	});
});
