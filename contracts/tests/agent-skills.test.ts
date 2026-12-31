import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	builtInSkills, mergeSkills, parseSkill, skillFromFiles, skillInstructions, skillTools, SkillFormatError,
} from '../../packages/app/src/ai/skills';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/agent-skills-v1.json', import.meta.url), 'utf8'));

/** Supplies the shared arguments through the SDK's ordinary tool call interface. */
async function open(tools: ReturnType<typeof skillTools>, name: string, file: string | null): Promise<unknown> {
	const tool = tools[0] as unknown as { invoke(context: unknown, input: string): Promise<unknown> };
	return tool.invoke({}, JSON.stringify({ name, file }));
}

test('Agent Skills share parsing, precedence, lazy file access and packaged references', async () => {
	assert.equal(fixture.version, 1);
	for (const entry of fixture.valid) assert.deepEqual(parseSkill(entry.markdown, entry.folder), entry.expected);
	for (const entry of fixture.invalid) assert.throws(() => parseSkill(entry.markdown, entry.folder), SkillFormatError);

	const skill = skillFromFiles('release-check', fixture.files);
	const overridden = mergeSkills([skill], [fixture.replacement]);
	assert.deepEqual(overridden, [fixture.replacement]);
	assert.deepEqual(skillTools(overridden), []);
	assert.ok(skillInstructions(overridden).includes(fixture.replacement.path));
	assert.ok(!skillInstructions([skill]).includes(fixture.files['references/checklist.md']));

	const tools = skillTools([skill]);
	assert.deepEqual(await open(tools, skill.name, null), { name: skill.name, file: 'SKILL.md', content: fixture.files['SKILL.md'] });
	assert.deepEqual(await open(tools, skill.name, 'references/checklist.md'), {
		name: skill.name, file: 'references/checklist.md', content: fixture.files['references/checklist.md'],
	});
	assert.deepEqual(await open(tools, fixture.notes.unlisted, null), { error: `No skill is named "${fixture.notes.unlisted}".` });
	const packaged = builtInSkills().find(item => item.name === fixture.notes.skill);
	assert.ok(packaged?.files?.[fixture.notes.reference]);
});
