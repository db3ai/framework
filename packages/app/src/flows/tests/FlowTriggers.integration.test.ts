import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Database } from '../../db';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '../../db/test/db';
import { DatabaseQueueDriver, FailedJob, QueuedJob } from '../../queue';
import { App } from '../../server';
import { Scheduler, ScheduledOccurrence } from '../../scheduler';
import { nextScheduledMinute } from '../../scheduler/scheduleTime';
import { FLOW_MODELS, FileFlowDefinitionStore, FlowDefinitionError, FlowRun, Flows, FlowStartJob, FlowStepJob, FlowStepRun, FlowTriggerDelivery, FlowTriggers, type FlowBlockDefinition, type FlowGraphDefinition, type FlowValues } from '../index';
import { registerFlowTriggerRoutes } from '../triggers/fastify';
import { graphTestBlocks, leadIntakeFlow } from './flowGraphFixtures';

/** Tests real trigger routes and queue steps using the active application. */
class TriggerTestApp extends App {
	flows!: Flows;
}

const env = { LEAD_TOKEN: 'secret-token-123', TURNSTILE_SECRET: 'ts-secret', TURNSTILE_SITE: 'site-key-1' };

/** One portable webhook delivery, with raw JSON for canonical retry cases. */
interface NotesDelivery {
	name: string;
	flow?: string;
	trigger?: string;
	authorization?: string;
	key?: string;
	body: string;
	status: number;
	output?: string;
	repeats?: string;
}

/** A hosted form response and its expected durable effect. */
interface NotesFormCase {
	name: string;
	flow?: string;
	trigger: string;
	contentType?: string;
	body?: string;
	largeBody?: boolean;
	status: number;
	frameAncestors?: string;
	includes?: string[];
	excludes?: string[];
	fieldOrder?: string[];
	output?: string;
}

/** Common authored calendar cases and the expected late-run effect. */
interface NotesScheduleFixture {
	definition: FlowGraphDefinition;
	child: FlowGraphDefinition;
	calendar: { name: string; config: FlowValues; after: string; due?: string }[];
	occurrence: { name: string; seedAfter: string; due: string; latestLabel: string; output: string };
}

const notesRecord: FlowBlockDefinition = {
	type: 'notes.record',
	name: 'Record note',
	inputs: { label: { type: 'string', required: true } },
	outputs: { saved: { type: 'string', required: true } },
	/** Retains the submitted label in the completed run. */
	run: input => ({ saved: input.label }),
};

describe('Flow triggers', () => {
	let database: GeneratedTestDatabase | null = null;
	let db: Knex;
	let app: TriggerTestApp | null = null;
	let root: string;
	let flows: Flows;
	let server: FastifyInstance;
	let turnstileAnswers: boolean[];
	let turnstileCalls: URLSearchParams[];

	beforeAll(async () => {
		database = await createGeneratedTestDatabase('flows_triggers');
		db = database.db;
		app = new TriggerTestApp({
			db,
			queue: { queue: 'flows', retryDelaySeconds: 0, queueMonitor: false, jobResolver: async ({ jobName }) => {
				if (jobName === FlowStepJob.jobName) return FlowStepJob;
				if (jobName === FlowStartJob.jobName) return FlowStartJob;
				return null;
			} },
		});
		await new Database(db, { reportSchemaDiff: false }).install(QueuedJob, FailedJob, ScheduledOccurrence, ...FLOW_MODELS);
	});

	beforeEach(async () => {
		for (const table of ['flow_trigger_deliveries', 'flow_run_events', 'flow_step_runs', 'flow_runs', 'scheduled_occurrences', 'jobs']) await db(table).delete();
		root = await mkdtemp(join(tmpdir(), 'db3-flow-triggers-'));
		flows = new Flows({ queue: app!.queue, definitions: new FileFlowDefinitionStore({ root }), blocks: graphTestBlocks, queueName: 'flows', env: () => env });
		app!.flows = flows;
		const flow = leadIntakeFlow();
		flow.triggers = {
			website: { type: 'trigger.webhook', config: { token: { secret: 'LEAD_TOKEN' } } },
			contact: { type: 'trigger.form', config: { title: 'Contact us', thanks: 'Thanks, we will be in touch.' } },
			guarded: { type: 'trigger.form', config: { title: 'Guarded', turnstileSiteKey: '{{env.TURNSTILE_SITE}}', turnstileSecret: { secret: 'TURNSTILE_SECRET' } } },
			nightly: { type: 'trigger.schedule', config: { every: 'day', at: '07:00', input: { email: 'digest@example.com', message: 'Nightly check' } } },
		};
		await flows.saveDefinition(flow);

		turnstileAnswers = [];
		turnstileCalls = [];
		const triggers = new FlowTriggers(flows, {
			env: () => env,
			fetch: (async (_url: string, init: { body: URLSearchParams }) => {
				turnstileCalls.push(init.body);
				return Response.json({ success: turnstileAnswers.shift() ?? false });
			}) as unknown as typeof fetch,
		});
		server = Fastify();
		await registerFlowTriggerRoutes(server, () => triggers);
	});

	afterEach(async () => {
		try {
			await server?.close();
		} finally {
			if (root) await rm(root, { recursive: true, force: true });
		}
	});

	afterAll(async () => {
		await app?.close();
		await database?.destroy();
	});

	it('accepts the shared Notes webhook deliveries through HTTP and the durable worker', async () => {
		const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/notes-webhooks.json', import.meta.url), 'utf8')) as {
			definition: FlowGraphDefinition;
			settings: Record<string, string>;
			deliveries: NotesDelivery[];
			race: NotesDelivery;
		};
		await server.close();
		const notes = new Flows({
			queue: app!.queue,
			definitions: new FileFlowDefinitionStore({ root }),
			blocks: [notesRecord],
			queueName: 'flows',
			env: () => fixture.settings,
		});
		app!.flows = notes;
		await notes.saveDefinition(fixture.definition);
		server = Fastify();
		await registerFlowTriggerRoutes(server, () => notes.triggers);
		const accepted = new Map<string, { id: string; output: string }>();
		for (const delivery of fixture.deliveries) {
			const response = await deliverNotesWebhook(server, fixture.definition.name, delivery);
			expect(response.statusCode, delivery.name).toBe(delivery.status);
			if (delivery.status !== 202) continue;
			const body = response.json();
			expect(body).toMatchObject({ status: 'accepted', duplicate: Boolean(delivery.repeats) });
			if (delivery.repeats) {
				expect(body.runId).toBe(accepted.get(delivery.repeats)?.id);
			} else {
				accepted.set(delivery.name, { id: body.runId, output: delivery.output! });
			}
		}
		const racing = await Promise.all(Array.from({ length: 6 }, () => deliverNotesWebhook(server, fixture.definition.name, fixture.race)));
		expect(racing.map(response => response.statusCode)).toEqual(Array(6).fill(fixture.race.status));
		const results = racing.map(response => response.json());
		expect(results.filter(result => !result.duplicate)).toHaveLength(1);
		expect(new Set(results.map(result => result.runId)).size).toBe(1);
		accepted.set(fixture.race.name, { id: results[0].runId, output: fixture.race.output! });
		expect(await FlowRun.query().count()).toBe(accepted.size);
		while (await app!.queue.processNextJob('flows')) {
			// Drain the finite fixture through the registered real worker.
		}
		for (const result of accepted.values()) {
			expect(await FlowRun.findOrFail(result.id)).toMatchObject({ status: 'completed', output: { saved: result.output } });
		}
	});

	it('shares Notes form rendering, challenge checks and durable outcomes across editions', async () => {
		const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/notes-forms.json', import.meta.url), 'utf8')) as {
			definition: FlowGraphDefinition;
			settings: Record<string, string>;
			pages: NotesFormCase[];
			submissions: NotesFormCase[];
			expectedChallenges: string[];
			remoteIP: string;
		};
		await server.close();
		const notes = new Flows({
			queue: app!.queue,
			definitions: new FileFlowDefinitionStore({ root }),
			blocks: [notesRecord],
			queueName: 'flows',
		});
		app!.flows = notes;
		await notes.saveDefinition(fixture.definition);
		const verified: string[] = [];
		const triggers = new FlowTriggers(notes, {
			env: () => fixture.settings,
			fetch: async (_url, init) => {
				const fields = init!.body as URLSearchParams;
				expect(fields.get('secret')).toBe(fixture.settings.NOTES_CHALLENGE_SECRET);
				expect(fields.get('remoteip')).toBe(fixture.remoteIP);
				const response = fields.get('response')!;
				verified.push(response);
				return Response.json({ success: response === 'fixture-pass' });
			},
		});
		server = Fastify();
		await registerFlowTriggerRoutes(server, () => triggers);
		for (const [method, cases] of [['GET', fixture.pages], ['POST', fixture.submissions]] as const) {
			for (const form of cases) {
				const response = await server.inject({
					method,
					url: `/_db3/flows/${form.flow ?? fixture.definition.name}/${form.trigger}/form?campaign=fixture`,
					remoteAddress: fixture.remoteIP,
					...(method === 'POST' ? {
						headers: { 'content-type': form.contentType ?? 'application/x-www-form-urlencoded' },
						payload: form.largeBody ? 'body=' + 'a'.repeat(64 * 1024) : form.body,
					} : {}),
				});
				expect(response.statusCode, form.name).toBe(form.status);
				if (form.frameAncestors !== undefined) {
					expect(response.headers['content-security-policy'], form.name).toContain(`frame-ancestors ${form.frameAncestors}`);
					expect(response.headers['cache-control'], form.name).toBe('no-store');
				}
				for (const text of form.includes ?? []) expect(response.body, form.name).toContain(text);
				for (const text of form.excludes ?? []) expect(response.body, form.name).not.toContain(text);
				let position = -1;
				for (const field of form.fieldOrder ?? []) {
					const next = response.body.indexOf(`name="${field}"`);
					expect(next, form.name).toBeGreaterThan(position);
					position = next;
				}
			}
		}
		expect(verified).toEqual(fixture.expectedChallenges);
		for (let delivery = 0; delivery < 16 && await app!.queue.processNextJob('flows'); delivery++) {
			// Drain the finite fixture with its real queue handler.
		}
		const runs = await FlowRun.where('flowId', fixture.definition.id).all();
		expect(runs.every(run => run.status === 'completed')).toBe(true);
		expect(runs.map(run => run.output?.saved).sort())
			.toEqual(fixture.submissions.flatMap(form => form.output ? [form.output] : []).sort());
	});

	it('starts a run from a webhook with the right token only', async () => {
		const payload = { email: 'ana@example.com', message: 'Hello' };
		expect((await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload })).statusCode).toBe(401);
		expect((await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload, headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
		expect((await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/contact', payload, headers: { authorization: 'Bearer secret-token-123' } })).statusCode).toBe(404);

		const accepted = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload, headers: { authorization: 'Bearer secret-token-123' } });
		expect(accepted.statusCode).toBe(202);
		const run = await FlowRun.findOrFail(accepted.json().runId);
		expect(run.input).toEqual(payload);

		const extra = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload: { ...payload, admin: true }, headers: { authorization: 'Bearer secret-token-123' } });
		expect(extra.statusCode).toBe(400);
		expect(extra.json().error).toMatch(/no input admin/);
	});

	it('returns the first run for a repeated Idempotency-Key and refuses it with other inputs', async () => {
		const headers = { authorization: 'Bearer secret-token-123', 'idempotency-key': 'delivery-1' };
		const first = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload: { email: 'a@example.com', message: 'Hi' }, headers });
		const again = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload: { message: 'Hi', email: 'a@example.com' }, headers });
		const other = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/website', payload: { email: 'b@example.com', message: 'Hi' }, headers });

		expect(first.json()).toMatchObject({ duplicate: false });
		expect(again.json()).toEqual({ runId: first.json().runId, status: 'accepted', duplicate: true });
		expect(other.statusCode).toBe(409);
		expect(await FlowRun.query().count()).toBe(1);
	});

	it('serves an embeddable form built from the flow inputs and starts a run when sent', async () => {
		const page = await server.inject({ method: 'GET', url: '/_db3/flows/lead-intake/contact/form' });
		expect(page.statusCode).toBe(200);
		expect(page.headers['content-security-policy']).toContain('frame-ancestors *');
		expect(page.body).toContain('<h1>Contact us</h1>');
		expect(page.body).toMatch(/<input id="f-email" type="email" name="email"/);
		expect(page.body).toMatch(/<textarea id="f-message" name="message"/);

		const missing = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/contact/form', payload: 'email=ana%40example.com', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
		expect(missing.statusCode).toBe(422);
		expect(missing.body).toContain('role="alert"');
		expect(missing.body).toContain('value="ana@example.com"');

		const sent = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/contact/form', payload: 'email=ana%40example.com&message=Hello+there', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
		expect(sent.statusCode).toBe(200);
		expect(sent.body).toContain('Thanks, we will be in touch.');
		const [run] = await FlowRun.query().all();
		expect(run.input).toEqual({ email: 'ana@example.com', message: 'Hello there' });

		const bot = await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/contact/form', payload: 'email=x%40example.com&message=spam&_website=http%3A%2F%2Fspam', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
		expect(bot.statusCode).toBe(200);
		expect(await FlowRun.query().count()).toBe(1);
	});

	it('checks Turnstile before starting a run from a guarded form', async () => {
		const page = await server.inject({ method: 'GET', url: '/_db3/flows/lead-intake/guarded/form' });
		expect(page.body).toContain('data-sitekey="site-key-1"');

		const body = 'email=ana%40example.com&message=Hi&cf-turnstile-response=token-1';
		const headers = { 'content-type': 'application/x-www-form-urlencoded' };
		turnstileAnswers.push(false);
		expect((await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/guarded/form', payload: body, headers })).statusCode).toBe(422);
		turnstileAnswers.push(true);
		expect((await server.inject({ method: 'POST', url: '/_db3/flows/lead-intake/guarded/form', payload: body, headers })).statusCode).toBe(200);

		expect(turnstileCalls.map(call => call.get('secret'))).toEqual(['ts-secret', 'ts-secret']);
		expect(await FlowRun.query().count()).toBe(1);
	});

	it('registers schedule triggers with the scheduler', async () => {
		const names = await flows.triggers.schedule(app!.scheduler);
		expect(names).toEqual(['lead-intake/nightly']);
		const definition = app!.scheduler.definitions().find(item => item.name === 'flows.lead-intake.nightly');
		expect(definition).toMatchObject({ kind: 'job', frequency: { type: 'daily' } });
	});

	it('recovers a late Notes occurrence and its accepted child after interrupted acknowledgements', async () => {
		const fixture = JSON.parse(await readFile(new URL('../../../../../contracts/fixtures/notes-schedules.json', import.meta.url), 'utf8')) as NotesScheduleFixture;
		const notesFlows = new Flows({ queue: app!.queue, definitions: new FileFlowDefinitionStore({ root: join(root, 'notes') }), blocks: [notesRecord], queueName: 'flows' });
		app!.flows = notesFlows;
		const source = new Database(db, { reportSchemaDiff: false });
		await notesFlows.saveDefinition(fixture.child);
		for (const item of fixture.calendar) {
			const calendar = new Scheduler(source, app!.queue);
			try {
				await notesFlows.saveDefinition({ ...fixture.definition, triggers: { test: { type: 'trigger.schedule', config: item.config } } });
				if (item.due === undefined) {
					await expect(notesFlows.triggers.schedule(calendar), item.name).rejects.toThrow(/timezone/);
					continue;
				}
				await notesFlows.triggers.schedule(calendar);
				const [schedule] = calendar.definitions();
				expect(nextScheduledMinute(schedule!.frequency, schedule!.timezone, new Date(item.after)), item.name).toEqual(new Date(item.due));
			} finally { calendar.close(); }
		}
		const expected = fixture.occurrence;
		const first = new Scheduler(source, app!.queue);
		const peer = new Scheduler(source, app!.queue);
		try {
			await notesFlows.saveDefinition(fixture.definition);
			await notesFlows.triggers.schedule(first);
			await notesFlows.triggers.schedule(peer);
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				vi.setSystemTime(new Date(expected.seedAfter));
				await Promise.all([first.keep(), peer.keep()]);
			} finally { vi.useRealTimers(); peer.close(); }
			const accepted = await ScheduledOccurrence.where({ name: expected.name }).all();
			expect(accepted).toHaveLength(1);
			expect(accepted[0]).toMatchObject({ scheduledFor: new Date(expected.due), status: 'queued', queueJobId: expect.any(String) });
			const latest = structuredClone(fixture.definition);
			latest.steps.accept!.config = { label: expected.latestLabel };
			await notesFlows.saveDefinition(latest);
			const before = Date.now();
			await refuseFlowAcknowledgement(db, accepted[0]!.queueJobId!, () => app!.queue.workNextJob('flows'));
			const receipt = await FlowTriggerDelivery.where({ flowId: latest.id, trigger: '@schedule' }).firstOrFail();
			const parent = await receipt.run!.load();
			expect(parent?.status).toBe('queued');
			expect(await app!.queue.workNextJob('flows')).toMatchObject({ status: 'succeeded', job: { attempts: 2 } });
			expect(await FlowRun.where({ flowId: latest.id }).count()).toBe(1);
			const awaiting = await FlowStepRun.where({ run: parent, blockId: 'accept' }).firstOrFail();
			await refuseFlowAcknowledgement(db, awaiting.queueJobId!, () => app!.queue.workNextJob('flows'));
			const linked = await FlowStepRun.findOrFail(awaiting.id!);
			const child = await linked.nestedRun!.load();
			expect(linked.status).toBe('waiting');
			expect(child).toMatchObject({ flowId: fixture.child.id, status: 'queued', input: { label: expected.output } });
			// Older workers saved a waiting child before setting the step link.
			await db(FlowStepRun.table).where({ id: linked.id }).update({ nested_run_id: null });
			expect(await app!.queue.workNextJob('flows')).toMatchObject({ status: 'succeeded', job: { attempts: 2 } });
			expect((await FlowStepRun.findOrFail(linked.id!)).nestedRun?.id).toBe(child!.id);
			expect(await FlowRun.where({ flowId: fixture.child.id }).count()).toBe(1);
			const driver = new DatabaseQueueDriver(source);
			const abandoned = await driver.pop('flows', { retryAfterSeconds: 90 });
			expect(abandoned?.payload.data.runId).toBe(child!.id);
			await db(QueuedJob.table).where({ id: abandoned!.id }).update({ reserved_at: 0 });
			expect(await driver.touch(abandoned!, 90)).toBe(false);
			expect(await app!.queue.workNextJob('flows')).toMatchObject({ status: 'succeeded', job: { id: abandoned!.id, attempts: 2 } });
			const after = Date.now();
			expect(await app!.queue.workNextJob('flows')).toBeNull();
			const receipts = await ScheduledOccurrence.where({ name: expected.name }).all();
			expect(receipts).toHaveLength(2);
			const due = receipts.find(receipt => receipt.id === accepted[0]!.id);
			const next = receipts.find(receipt => receipt.id !== accepted[0]!.id);
			expect(due?.status).toBe('succeeded');
			expect(next?.status).toBe('queued');
			expect(next!.scheduledFor!.getTime()).toBeGreaterThan(before);
			expect(next!.scheduledFor!.getTime()).toBeLessThanOrEqual(Math.floor(after / 60_000) * 60_000 + 60_000);
			expect(await FlowRun.findOrFail(parent!.id!)).toMatchObject({ status: 'completed', output: { saved: expected.output } });
			expect(await FlowRun.findOrFail(child!.id!)).toMatchObject({ status: 'completed', output: { saved: expected.output } });
			expect(await FlowTriggerDelivery.where({ flowId: latest.id, trigger: '@schedule' }).count()).toBe(1);
		} finally { first.close(); peer.close(); }
	});

	it('refuses a webhook without a token setting when the flow is checked', async () => {
		const flow = leadIntakeFlow();
		flow.triggers = { website: { type: 'trigger.webhook' }, nightly: { type: 'trigger.schedule', config: { every: 'week' } } };
		await expect(flows.saveDefinition(flow)).rejects.toThrow(FlowDefinitionError);
		await expect(flows.saveDefinition(flow)).rejects.toThrow(/token setting[\s\S]*every is minute, hour or day/);
	});
});

/** Interrupts the real SQL acknowledgement and makes the same saved delivery immediately eligible. */
async function refuseFlowAcknowledgement(db: Knex, id: string, work: () => Promise<unknown>): Promise<void> {
	await db.raw(`CREATE TRIGGER reject_flow_acknowledgement BEFORE DELETE ON jobs FOR EACH ROW
		BEGIN IF OLD.id=? THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='scheduled flow acknowledgement unavailable'; END IF; END`, [id]);
	try {
		await expect(work()).resolves.toMatchObject({ job: { id: Number(id) }, status: 'released' });
	} finally {
		await db.raw('DROP TRIGGER reject_flow_acknowledgement');
	}
	await db(QueuedJob.table).where({ id }).update({ available_at: 0 });
}

/** Posts the fixture's exact JSON body to the configured webhook route. */
function deliverNotesWebhook(server: FastifyInstance, flow: string, delivery: NotesDelivery) {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (delivery.authorization !== undefined) headers.authorization = delivery.authorization;
	if (delivery.key !== undefined) headers['idempotency-key'] = delivery.key;
	return server.inject({
		method: 'POST',
		url: `/_db3/flows/${delivery.flow ?? flow}/${delivery.trigger ?? 'incoming'}`,
		headers,
		payload: delivery.body,
	});
}
