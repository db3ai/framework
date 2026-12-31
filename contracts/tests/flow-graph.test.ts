import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FLOW_SYSTEM_BLOCKS, FlowBlockRegistry, FlowDefinitionError, FlowGraphCompiler, type FlowBlockDefinition, type FlowGraphDefinition, type FlowValues } from '@db3.ai/app/flows';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/flow-graph-v2.json', import.meta.url), 'utf8')) as {
	blocks: FlowBlockDefinition[];
	order: string[];
	archiveAncestors: string[];
	routeExits: string[];
	invalid: { at: (string | number)[]; value: unknown; issue: string }[];
};
const definition = JSON.parse(readFileSync(new URL('../fixtures/note-intake.flow.json', import.meta.url), 'utf8')) as FlowGraphDefinition;

const handlers: Record<string, (input: FlowValues) => FlowValues> = {
	'notes.normalise': input => ({ body: String(input.body).trim() }),
	'notes.summary': input => {
		if (input.body === 'provider unavailable') throw new Error('Provider unavailable.');
		return { summary: `Summary of ${input.body}` };
	},
	'notes.record': input => ({ saved: input.label }),
};

test('the same note-intake graph compiles into the same steps, exits and joins', () => {
	const compiler = new FlowGraphCompiler(new FlowBlockRegistry([
		...FLOW_SYSTEM_BLOCKS,
		...fixture.blocks.map(block => ({ ...block, run: handlers[block.type] })),
	]));
	const graph = compiler.compile(definition);
	assert.deepEqual(graph.steps.map(step => step.name), fixture.order);
	assert.deepEqual([...graph.byName.get('archive')!.ancestors].sort(), fixture.archiveAncestors);
	assert.deepEqual(graph.byName.get('route')!.exits, fixture.routeExits);
	for (const { at, value, issue } of fixture.invalid) {
		const mutated = structuredClone(definition);
		let current: any = mutated;
		for (const key of at.slice(0, -1)) current = current[key];
		current[at.at(-1)!] = value;
		assert.throws(() => compiler.compile(mutated), error =>
			error instanceof FlowDefinitionError && error.issues.some(entry => entry.path === issue), at.join('/'));
	}
});
