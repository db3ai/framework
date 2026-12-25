import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentFiles, agentFromFiles, FileAgentDefinitionStore, parseAgentDefinition, renderInstructions } from '@db3.ai/app/ai';
import * as ai from '@db3.ai/app/ai';
import { fileURLToPath } from 'node:url';
import { NoteReview } from '../../apps/starter/server/agents/NoteReview';
import { describeAgents } from '../../packages/app/src/cli/commands/agents';

test('TypeScript reads and formats portable agent definitions and renders trusted context', async () => {
	const fixture = JSON.parse(readFileSync(new URL('../fixtures/defined-agents-v1.json', import.meta.url), 'utf8'));
	const directory = new URL('../../apps/starter/db3/agents/', import.meta.url);
	const json = readFileSync(new URL(`${fixture.name}/agent.json`, directory), 'utf8');
	const instructions = readFileSync(new URL(`${fixture.name}/instructions.md`, directory), 'utf8');
	const stored = agentFromFiles(fixture.name, json, instructions);
	assert.equal(stored.revision, createHash('sha256').update(json).update('\0').update(instructions).digest('hex'));
	assert.deepEqual(await new FileAgentDefinitionStore(fileURLToPath(directory)).list(), [stored]);
	assert.equal(renderInstructions(stored.instructions, fixture.run.context).trimEnd(), fixture.run.instructions);
	assert.equal(renderInstructions(fixture.template.input, fixture.template.context), fixture.template.output);
	assert.throws(() => agentFromFiles('other', json, instructions));
	assert.equal(parseAgentDefinition(JSON.parse('{"version":1.0,"name":"example","maxTurns":8.0}')).maxTurns, 8);
	for (const invalid of fixture.invalid) assert.throws(() => parseAgentDefinition(JSON.parse(invalid)));
	for (const { definition, instructions, formatted } of fixture.format) {
		const result = agentFiles({ definition, instructions });
		assert.equal(result.json, formatted.json);
		assert.equal(result.instructions, formatted.instructions);
		assert.equal(result.revision, formatted.revision);
		assert.equal(agentFromFiles(definition.name, result.json, result.instructions).revision, result.revision);
	}
});

test('TypeScript describes standalone agents and independent overrides over the same file revision', async () => {
	const { name, overrides, run } = JSON.parse(readFileSync(new URL('../fixtures/defined-agents-v1.json', import.meta.url), 'utf8'));
	const directory = fileURLToPath(new URL('../../apps/starter/', import.meta.url));
	const base = await new FileAgentDefinitionStore(join(directory, 'db3/agents')).read(name);
	assert.ok(base);
	const alias = ai.defineAgent({
		name: overrides.alias, from: name, title: overrides.title, maxTurns: overrides.maxTurns,
		instructions: overrides.fixedInstructions, context: [], tools: [],
	});
	const configured = ai.defineAgent({ ...NoteReview.spec, model: overrides.model });
	const standalone = ai.defineAgent({ name: overrides.standalone, instructions: overrides.fixedInstructions });
	const missing = ai.defineAgent({ name: overrides.missing, from: overrides.absentSource });
	const entries = await describeAgents(directory, { agents: [alias, configured, standalone, missing], tools: [], ai });
	assert.equal(entries.length, 4);
	const byName = new Map(entries.map(entry => [entry.name, entry]));
	const main = byName.get(name)!;
	assert.equal(main.kind, 'files+code');
	assert.equal(main.instructions, null);
	assert.equal(main.model, overrides.model);
	assert.equal(main.revision, base.revision);
	assert.deepEqual(main.overrides, ['model', 'instructions', 'tools']);
	assert.deepEqual(main.tools, [run.tool]);
	assert.deepEqual(main.context, base.definition.context);
	const brief = byName.get(overrides.alias)!;
	assert.equal(brief.kind, 'files+code');
	assert.equal(brief.revision, base.revision);
	assert.equal(brief.model, base.definition.model ?? null);
	assert.equal(brief.instructions, overrides.fixedInstructions);
	assert.equal(brief.title, overrides.title);
	assert.equal(brief.maxTurns, overrides.maxTurns);
	assert.deepEqual(brief.overrides, ['title', 'maxTurns', 'context', 'instructions', 'tools']);
	assert.deepEqual(brief.tools, []);
	assert.deepEqual(brief.context, []);
	assert.equal(byName.get(overrides.standalone)?.kind, 'code');
	assert.equal(byName.get(overrides.standalone)?.path, null);
	assert.equal(byName.get(overrides.missing)?.kind, 'files+code');
	assert.equal(byName.get(overrides.missing)?.path, null);
	assert.equal(byName.get(overrides.missing)?.revision, null);
});
