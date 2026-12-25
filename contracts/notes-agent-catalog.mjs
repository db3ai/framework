import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import expected from './fixtures/notes-agent-catalog-v1.json' with { type: 'json' };

const source = new URL('../apps/starter/db3/agents/note-review/', import.meta.url);
const definitionText = readFileSync(new URL('agent.json', source), 'utf8');
const instructions = readFileSync(new URL('instructions.md', source), 'utf8');
const { version: _version, tools, ...metadata } = JSON.parse(definitionText);
const review = {
	...expected.agents[0], ...metadata,
	kind: 'files+code', overrides: ['instructions', 'tools'],
	instructions: null, path: 'db3/agents/note-review', tools: tools.map(tool => tool.name),
	revision: createHash('sha256').update(definitionText).update('\0').update(instructions).digest('hex'),
};

/** Checks the shared release metadata and each language's declaration type. */
export function assertNotesAgentCatalog(edition, output, readAgentCatalog) {
	const catalogue = JSON.parse(output);
	assert.deepEqual(readAgentCatalog(output), { agents: catalogue.agents, tools: catalogue.tools });
	const [configuredReview, code] = catalogue.agents;
	assert.equal(catalogue.agents.length, 2);
	assert.deepEqual(configuredReview, { ...review, className: edition === 'typescript' ? 'Extended' : null });
	const { kind, className, overrides, ...common } = code;
	if (edition === 'typescript') {
		assert.equal(kind, 'class');
		assert.equal(className, 'NoteAssistant');
		assert.deepEqual(overrides, ['instructions', 'tools', 'model', 'maxTurns', 'reasoningEffort', 'context']);
	} else {
		assert.equal(kind, 'code');
		assert.equal(className, null);
		assert.deepEqual(overrides, []);
	}
	assert.deepEqual({ ...catalogue, agents: [common] }, expected);
}
