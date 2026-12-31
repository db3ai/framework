import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Database } from '../../db';
import { ulid } from '@db3.ai/pure/ulid';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../db/test/db';
import { FailedJob, QueuedJob } from '../../queue';
import { App } from '../../server';
import { FLOW_MODELS, FLOW_REPLAY_DEFINITION, FLOW_RUN_EVENT_TYPE, FLOW_RUN_STATUS, FLOW_STEP_STATUS, FileFlowDefinitionStore, FlowDefinitionError, FlowRun, FlowRunEvent, Flows, FlowStepJob, FlowStepRun, type FlowBlockDefinition, type FlowGraphDefinition, type FlowValues } from '../index';
import { graphTestBlocks, leadIntakeFlow } from './flowGraphFixtures';
import { ConsoleFlowRuns, knexExecutor } from '../../console';

/** Test app exposing the flow service through the active-app seam. */
class FlowGraphTestApp extends App {
	flows!: Flows;
}

/** Shared Notes child-call expectations, including both forms of run lineage. */
interface ChildFlowCase {
	flow: string;
	input: FlowValues;
	status: string;
	output: FlowValues | null;
	steps: Record<string, {
		status: string;
		exit?: string;
		detached?: boolean;
		child?: { status: string; output: FlowValues | null };
	}>;
}

describe('Flows file shape 2', () => {
	let database: GeneratedTestDatabase | null = null;
	let db: Knex;
	let app: FlowGraphTestApp | null = null;
	let root: string | undefined;
	let flows: Flows;
	let flow: FlowGraphDefinition;

	beforeAll(async () => {
		database = await createGeneratedTestDatabase('flows_graph');
		db = database.db;
		app = new FlowGraphTestApp({
			db,
			queue: {
				queue: 'flows',
				retryDelaySeconds: 0,
				queueMonitor: false,
				jobResolver: async ({ jobName }) => jobName === FlowStepJob.jobName ? FlowStepJob : null,
			},
		});
		await new Database(db, { reportSchemaDiff: false }).install(QueuedJob, FailedJob, ...FLOW_MODELS);
	});

	beforeEach(async () => {
		await db('flow_run_events').delete();
		await db('flow_step_runs').delete();
		await db('flow_runs').delete();
		await db('jobs_failed').delete();
		await db('jobs').delete();

		root = await mkdtemp(join(tmpdir(), 'db3-flows-v2-'));
		flows = new Flows({
			queue: app!.queue,
			definitions: new FileFlowDefinitionStore({ root }),
			blocks: graphTestBlocks,
			queueName: 'flows',
			maxTries: 2,
		});
		app!.flows = flows;
		flow = leadIntakeFlow();
		await flows.saveDefinition(flow);
	});

	afterEach(async () => {
		if (root) await rm(root, { recursive: true, force: true });
		root = undefined;
	});

	afterAll(async () => {
		await app?.close();
		await database?.destroy();
	});

	it('writes a readable file and lists it by name', async () => {
		const file = await readFile(join(root!, 'lead-intake.flow.json'), 'utf8');
		const parsed = JSON.parse(file);

		expect(Object.keys(parsed)).toEqual(['schemaVersion', 'id', 'name', 'title', 'inputs', 'outputs', 'triggers', 'steps', 'edges', 'layout']);
		expect(Object.keys(parsed.steps)).toEqual(['classify', 'block', 'crm', 'reply', 'page', 'alert']);

		const [summary] = await flows.definitions.list();
		expect(summary).toMatchObject({ id: flow.id, name: 'lead-intake', title: 'Lead intake' });
		expect(summary.outputs.kind).toEqual({ type: 'string', required: true });
		expect((await flows.definition('lead-intake')).definition).toEqual(flow);
	});

	it('refuses to save a flow that does not check', async () => {
		const broken = leadIntakeFlow();
		broken.steps.block.config = { label: '{{crm.saved}}' };

		await expect(flows.saveDefinition(broken)).rejects.toBeInstanceOf(FlowDefinitionError);
	});

	it('runs the lead branch side by side, skips spam, and routes a failure to its error exit', async () => {
		const created = await flows.start('lead-intake', { email: 'ana@example.com', message: 'We need a new website.' });
		expect(created.status).toBe(FLOW_RUN_STATUS.queued);

		await workUntilIdle(app!);

		const run = await FlowRun.findOrFail(created.id!);
		expect(run.status).toBe(FLOW_RUN_STATUS.completed);
		expect(run.output).toEqual({ kind: 'lead', reply: 'reply to ana@example.com' });

		const steps = Object.fromEntries((await FlowStepRun.where('run', run).orderBy('sequence').all()).map(step => [step.blockId, step]));
		expect(steps.classify).toMatchObject({ status: FLOW_STEP_STATUS.completed, exit: 'lead', output: { kind: 'lead', score: 87 } });
		expect(steps.block.status).toBe(FLOW_STEP_STATUS.skipped);
		expect(steps.crm).toMatchObject({ status: FLOW_STEP_STATUS.completed, input: { label: 'crm ana@example.com scored 87' } });
		expect(steps.reply.status).toBe(FLOW_STEP_STATUS.completed);
		expect(steps.page).toMatchObject({ status: FLOW_STEP_STATUS.failed, exit: 'error', attempt: 2 });
		expect(steps.alert).toMatchObject({ status: FLOW_STEP_STATUS.completed, output: { saved: 'paging failed: Chat service is down.' } });

		const events = await FlowRunEvent.where('run', run).orderBy('sequence').all();
		expect(events.map(event => event.sequence)).toEqual(events.map((_event, index) => index));
		expect(events.filter(event => event.type === FLOW_RUN_EVENT_TYPE.stepSkipped)).toHaveLength(1);
		expect(events.filter(event => event.type === FLOW_RUN_EVENT_TYPE.stepQueued).map(event => event.message)).toContain('Page team queued.');
		expect(events.at(-1)!.type).toBe(FLOW_RUN_EVENT_TYPE.runCompleted);
	});

	it('reads runs back with plain SQL, as Cloud does through a tunnel', async () => {
		const created = await flows.start('lead-intake', { email: 'ana@example.com', message: 'We need a new website.' });
		await flows.start('lead-intake', { email: 'bot@example.com', message: 'Win at the casino' });
		await workUntilIdle(app!);
		// The tunnel answers with rows as arrays, and bindings written in.
		const runner = knexExecutor(db);
		const reader = new ConsoleFlowRuns({ client: 'mysql2', run: async (sql, bindings) => ({ rows: (await runner.run(sql, bindings)).rows.map(row => Object.values(row)), affectedRows: 0 }) });

		const page = await reader.runs(flow.id, { search: 'ana@', perPage: 5 });
		expect(page.total).toBe(1);
		expect(page.runs[0]).toMatchObject({ id: created.id, status: 'completed', input: { email: 'ana@example.com' }, parentRun: null });
		expect((await reader.runs(flow.id, { status: 'failed' })).total).toBe(0);

		const details = await reader.details(created.id!);
		expect(details!.run.definitionSnapshot).toMatchObject({ name: 'lead-intake' });
		expect(details!.steps.find(step => step.blockId === 'classify')).toMatchObject({ exit: 'lead', output: { kind: 'lead', score: 87 }, run: created.id });
		expect(details!.events.at(-1)!.type).toBe(FLOW_RUN_EVENT_TYPE.runCompleted);
		expect(await reader.details('missing')).toBeNull();
	});

	it('takes the spam branch and skips everything on the lead side', async () => {
		const created = await flows.start('lead-intake', { email: 'bot@example.com', message: 'Win at the casino' });
		await workUntilIdle(app!);

		const run = await FlowRun.findOrFail(created.id!);
		const status = Object.fromEntries((await FlowStepRun.where('run', run).all()).map(step => [step.blockId, step.status]));

		expect(run.status).toBe(FLOW_RUN_STATUS.completed);
		expect(run.output).toEqual({ kind: 'spam', reply: null });
		expect(status).toEqual({
			classify: FLOW_STEP_STATUS.completed,
			block: FLOW_STEP_STATUS.completed,
			crm: FLOW_STEP_STATUS.skipped,
			reply: FLOW_STEP_STATUS.skipped,
			page: FLOW_STEP_STATUS.skipped,
			alert: FLOW_STEP_STATUS.skipped,
		});
	});

	it('executes the shared note intake cases through durable queue and flow storage', async () => {
		const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/flow-graph-v2.json', import.meta.url), 'utf8')) as {
			blocks: FlowBlockDefinition[];
			runs: { name: string; input: FlowValues; output: FlowValues; skipped: string[] }[];
			replay: { input: FlowValues; replacement: FlowValues; label: string; original: string; latest: string; replaced: string };
		};
		const definition = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/note-intake.flow.json', import.meta.url), 'utf8')) as FlowGraphDefinition;
		const notesFlows = useNotesFlows(app!, root!, fixture.blocks);
		await notesFlows.saveDefinition(definition);
		for (const expected of fixture.runs) {
			const started = await notesFlows.start(definition.name, expected.input);
			await workUntilIdle(app!);
			const run = await FlowRun.findOrFail(started.id!);
			expect(run.status, expected.name).toBe(FLOW_RUN_STATUS.completed);
			expect(run.output, expected.name).toEqual(expected.output);
			const steps = await FlowStepRun.where('run', run).all();
			expect(steps.filter(step => step.status === FLOW_STEP_STATUS.skipped).map(step => step.blockId!).sort()).toEqual(expected.skipped);
			if (expected.output.review) {
				expect(steps.find(step => step.blockId === 'summarise')).toMatchObject({ attempt: 2, status: FLOW_STEP_STATUS.failed, exit: 'error' });
			}
		}
		const first = await notesFlows.start(definition.name, fixture.replay.input);
		await workUntilIdle(app!);
		const changed = structuredClone(definition);
		changed.steps.archive.config = { label: fixture.replay.label };
		await notesFlows.saveDefinition(changed);
		const original = await notesFlows.replay(first.id!);
		const latest = await notesFlows.replay(first.id!, { definition: FLOW_REPLAY_DEFINITION.latest });
		const replaced = await notesFlows.replay(first.id!, { definition: FLOW_REPLAY_DEFINITION.latest, input: fixture.replay.replacement });
		await workUntilIdle(app!);
		expect(original.definitionRevision).toBe(first.definitionRevision);
		expect(latest.definitionRevision).not.toBe(first.definitionRevision);
		expect(replaced.replayDefinition).toBe(FLOW_REPLAY_DEFINITION.latest);
		expect((await FlowRun.findOrFail(original.id!)).output?.saved).toBe(fixture.replay.original);
		expect((await FlowRun.findOrFail(latest.id!)).output?.saved).toBe(fixture.replay.latest);
		expect((await FlowRun.findOrFail(replaced.id!)).output?.saved).toBe(fixture.replay.replaced);
	});

	it('honours the shared Notes child-flow and detached-run contracts', async () => {
		const { blocks } = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/flow-graph-v2.json', import.meta.url), 'utf8')) as {
			blocks: FlowBlockDefinition[];
		};
		const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/notes-child-flows.json', import.meta.url), 'utf8')) as {
			definitions: FlowGraphDefinition[];
			invalid: { definition: FlowGraphDefinition; issues: string[] };
			runs: ChildFlowCase[];
		};
		const notesFlows = useNotesFlows(app!, root!, blocks);
		for (const definition of fixture.definitions) await notesFlows.saveDefinition(definition);
		const error = await notesFlows.saveDefinition(fixture.invalid.definition).catch(error => error);
		expect(error).toBeInstanceOf(FlowDefinitionError);
		expect((error as FlowDefinitionError).issues.map(issue => issue.path).sort()).toEqual(fixture.invalid.issues);
		for (const expected of fixture.runs) {
			const started = await notesFlows.start(expected.flow, expected.input);
			const id = started.id!;
			await observeChildAdmission(app!, started, expected);
			await workUntilIdle(app!);
			const run = await FlowRun.findOrFail(id);
			expect(run).toMatchObject({ status: expected.status, output: expected.output });
			for (const [name, step] of Object.entries(expected.steps)) {
				const actual = await FlowStepRun.where({ run, blockId: name }).firstOrFail();
				expect(actual).toMatchObject({ status: step.status, exit: step.exit ?? null });
				if (!step.child) continue;
				const childId = step.detached ? actual.output?.runId : actual.nestedRun?.id;
				expect(typeof childId).toBe('string');
				const child = await FlowRun.findOrFail(String(childId));
				expect(child).toMatchObject(step.child);
				expect(child.parentRun?.id ?? null).toBe(step.detached ? null : id);
				expect(child.parentBlockId).toBe(step.detached ? null : name);
			}
		}
	});

	it('fails the run when a step fails with no error exit', async () => {
		flow.edges = flow.edges.filter(([from]) => from !== 'page.error');
		delete flow.steps.alert;
		await flows.saveDefinition(flow);

		const created = await flows.start(flow.id, { email: 'ana@example.com', message: 'Hello' });
		await workUntilIdle(app!);

		const run = await FlowRun.findOrFail(created.id!);
		expect(run.status).toBe(FLOW_RUN_STATUS.failed);
		expect(run.error?.message).toBe('Chat service is down.');
	});

	it('pages, filters and searches runs', async () => {
		for (const email of ['ana@example.com', 'bo@example.com', 'cy@example.com']) {
			await flows.start('lead-intake', { email, message: email === 'bo@example.com' ? 'casino' : 'Hello' });
		}
		await workUntilIdle(app!);

		const first = await flows.findRuns(flow.id, { page: 1, perPage: 2 });
		const second = await flows.findRuns(flow.id, { page: 2, perPage: 2 });
		expect(first.total).toBe(3);
		expect(first.runs).toHaveLength(2);
		expect(second.runs).toHaveLength(1);
		expect(new Set([...first.runs, ...second.runs].map(run => run.id)).size).toBe(3);

		const found = await flows.findRuns(flow.id, { search: 'bo@ex' });
		expect(found.runs.map(run => run.input?.email)).toEqual(['bo@example.com']);
		expect((await flows.findRuns(flow.id, { status: 'failed' })).total).toBe(0);
	});

	it('runs another flow and waits for its outputs, or starts one without waiting', async () => {
		const child: FlowGraphDefinition = {
			schemaVersion: 2, id: ulid(), name: 'crm-sync',
			inputs: { email: { type: 'string', required: true } },
			outputs: { crmId: { type: 'string', value: '{{save.saved}}' } },
			steps: { save: { type: 'test.record', config: { label: 'crm-{{input.email}}' } } },
			edges: [['input', 'save']],
		};
		const failing: FlowGraphDefinition = { ...child, id: ulid(), name: 'always-fails', outputs: {}, steps: { boom: { type: 'test.fail' } }, edges: [['input', 'boom']] };
		await flows.saveDefinition(child);
		await flows.saveDefinition(failing);
		const parent: FlowGraphDefinition = {
			schemaVersion: 2, id: ulid(), name: 'parent',
			inputs: { email: { type: 'string', required: true } },
			outputs: { crmId: { type: 'string', value: '{{sync.crmId}}' }, note: { type: 'string', value: '{{after-fail.saved}}' } },
			steps: {
				sync: { type: 'flow.run', flow: 'crm-sync', config: { email: '{{input.email}}' } },
				later: { type: 'flow.start', flow: 'crm-sync', config: { email: 'later@example.com' } },
				risky: { type: 'flow.run', flow: 'always-fails', config: { email: '{{input.email}}' } },
				'after-fail': { type: 'test.record', config: { label: 'child failed: {{risky.error.message}}' } },
			},
			edges: [['input', 'sync'], ['input', 'later'], ['sync', 'risky'], ['risky.error', 'after-fail']],
		};
		await flows.saveDefinition(parent);

		const created = await flows.start('parent', { email: 'ana@example.com' });
		await workUntilIdle(app!);

		const run = await FlowRun.findOrFail(created.id!);
		expect(run.status).toBe(FLOW_RUN_STATUS.completed);
		expect(run.output).toEqual({ crmId: 'crm-ana@example.com', note: 'child failed: Chat service is down.' });
		const steps = Object.fromEntries((await FlowStepRun.where('run', run).all()).map(step => [step.blockId, step]));
		expect(steps.sync.status).toBe(FLOW_STEP_STATUS.completed);
		expect(steps.risky).toMatchObject({ status: FLOW_STEP_STATUS.failed, exit: 'error' });
		const started = await FlowRun.findOrFail(String(steps.later.output?.runId));
		expect(started).toMatchObject({ status: FLOW_RUN_STATUS.completed, output: { crmId: 'crm-later@example.com' } });
		expect(started.parentRun).toBeNull();
	});

	it('refuses flow steps that name a missing flow, wrong inputs, or wait on themselves', async () => {
		const parent: FlowGraphDefinition = {
			schemaVersion: 2, id: ulid(), name: 'bad-parent', inputs: {},
			steps: {
				missing: { type: 'flow.run', flow: 'no-such-flow' },
				wrong: { type: 'flow.run', flow: 'lead-intake', config: { colour: 'blue' } },
				self: { type: 'flow.run', flow: 'bad-parent' },
			},
			edges: [['input', 'missing'], ['input', 'wrong'], ['input', 'self']],
		};
		const error = await flows.saveDefinition(parent).catch(caught => caught);
		expect(error).toBeInstanceOf(FlowDefinitionError);
		expect(error.message).toMatch(/no flow "no-such-flow"/);
		expect(error.message).toMatch(/lead-intake has no input "colour"/);
		expect(error.message).toMatch(/lead-intake needs "email"/);
		expect(error.message).toMatch(/cannot wait on itself/);
	});

	it('replays a run with its original file', async () => {
		const first = await flows.start('lead-intake', { email: 'ana@example.com', message: 'Hello' });
		await workUntilIdle(app!);

		flow.steps.reply.config = { label: 'thanks {{input.email}}' };
		await flows.saveDefinition(flow);

		const original = await flows.replay(first.id!, { definition: FLOW_REPLAY_DEFINITION.original });
		const latest = await flows.replay(first.id!, { definition: FLOW_REPLAY_DEFINITION.latest });
		await workUntilIdle(app!);

		expect((await FlowRun.findOrFail(original.id!)).output).toMatchObject({ reply: 'reply to ana@example.com' });
		expect((await FlowRun.findOrFail(latest.id!)).output).toMatchObject({ reply: 'thanks ana@example.com' });
	});
});

/** Binds the shared Notes blocks to the test queue and simulates the summary provider. */
function useNotesFlows(app: FlowGraphTestApp, root: string, blocks: FlowBlockDefinition[]): Flows {
	const handlers: Record<string, NonNullable<FlowBlockDefinition['run']>> = {
		'notes.normalise': input => ({ body: String(input.body).trim() }),
		'notes.summary': input => {
			if (input.body === 'provider unavailable') throw new Error('Provider unavailable.');
			return { summary: `Summary of ${input.body}` };
		},
		'notes.record': input => ({ saved: input.label }),
	};
	app.flows = new Flows({
		queue: app.queue,
		definitions: new FileFlowDefinitionStore({ root }),
		blocks: blocks.map(block => ({ ...block, run: handlers[block.type] })),
		queueName: 'flows',
		maxTries: 2,
	});
	return app.flows;
}

/** Observes the awaited link and the detached result before a child delivery runs. */
async function observeChildAdmission(app: App, run: FlowRun, expected: ChildFlowCase): Promise<void> {
	const detached = Object.keys(expected.steps).find(name => expected.steps[name].detached);
	let waited = false;
	let detachedStarted = detached === undefined;
	for (let attempt = 0; attempt < 8 && !(waited && detachedStarted); attempt++) {
		expect(await app.queue.processNextJob('flows')).toBeTruthy();
		const steps = await FlowStepRun.where('run', run).all();
		waited ||= steps.some(step => step.status === FLOW_STEP_STATUS.waiting && Boolean(step.nestedRun?.id));
		if (!detachedStarted) {
			const step = steps.find(row => row.blockId === detached);
			if (step?.status === FLOW_STEP_STATUS.completed) {
				const child = await FlowRun.findOrFail(String(step.output?.runId));
				expect(child.status).toBe(FLOW_RUN_STATUS.queued);
				detachedStarted = true;
			}
		}
	}
	expect(waited && detachedStarted).toBe(true);
}

/**
 * Processes queued jobs until none are left.
 *
 * @param app - Test application owning the queue.
 */
async function workUntilIdle(app: App): Promise<void> {
	while (await app.queue.processNextJob('flows')) {
		// Keep going until the run has nothing queued.
	}
}
