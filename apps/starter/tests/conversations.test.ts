import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { expect, it, vi } from 'vitest';
import { AiRequest, defineTool, FileAgentDefinitionStore, registerAgentTools, type AgentContextState } from '@db3.ai/app/ai';
import { createGeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { createApplication } from '../server/app';
import { NoteReview } from '../server/agents/NoteReview';
import type { StarterConfig } from '../server/config';
import { createServer } from '../server/http/createServer';
import { noteWordCount } from '../server/ai/noteWordCount';

const contracts = process.env.DB3_CONTRACTS_DIR;
const origin = 'http://localhost:5173';

/** Portable user input and replies produced by the simulated provider. */
interface NotesConversations {
	note: { title: string; body: string };
	otherNote: { title: string; body: string };
	first: { message: string; reply: string };
	failure: { message: string };
	followup: { message: string; reply: string };
	usage: ConversationUsage;
	queued: { first: { message: string; reply: string }; followup: { message: string; reply: string } };
	stop: { active: string; pending: string; lateReply: string; resume: { message: string; reply: string } };
	steering: { prompt: string; inline: string; late: string; answer: string; followupReply: string; image: NoteImage; lateImage: NoteImage };
}

/** Shared raster bytes and the original upload metadata. */
interface NoteImage {
	name: string;
	mimeType: string;
	bytes: number[];
}

/** Recorded model counters and expected totals shared by all three Notes launchers. */
interface ConversationUsage {
	model: string;
	tokens: { inputTokens: number; outputTokens: number; totalTokens: number; cachedTokens: number; reasoningTokens: number; cacheWriteTokens: number };
	empty: Record<string, number | null>;
	failed: Record<string, number | null>;
	one: Record<string, number | null>;
	two: Record<string, number | null>;
	unpriced: Record<string, number | null>;
}

/** Stable receipt returned before a worker starts executing the request. */
interface QueuedReceipt {
	conversationId: string;
	requestId: string;
	jobId: string;
}

/** Supplies a complete Responses stream at the existing model HTTP boundary. */
function simulatedText(text: string, index: number, measurement?: Pick<ConversationUsage, 'model' | 'tokens'> | null, priceable = true): Response {
	const item = { type: 'message', id: `msg_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	return simulatedResponse(item, index, text, measurement, priceable);
}

type SimulatedItem = { type: string; id: string } & Record<string, unknown>;

/** Emits completed model items through the installed Responses stream adapter. */
function simulatedResponse(items: SimulatedItem | SimulatedItem[], index: number, text?: string, measurement?: Pick<ConversationUsage, 'model' | 'tokens'> | null, priceable = true): Response {
	const counts = measurement?.tokens ?? { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedTokens: 0, reasoningTokens: 0, cacheWriteTokens: 0 };
	const output = Array.isArray(items) ? items : [items];
	const response = {
		id: `resp_${index}`, object: 'response', created_at: 1, model: priceable ? measurement?.model ?? 'test-model' : 'unpriced-fixture-model', status: 'completed', output,
		usage: measurement === null ? null : {
			input_tokens: counts.inputTokens, output_tokens: counts.outputTokens, total_tokens: counts.totalTokens,
			input_tokens_details: { cached_tokens: counts.cachedTokens, cache_write_tokens: counts.cacheWriteTokens },
			output_tokens_details: { reasoning_tokens: counts.reasoningTokens },
		},
	};
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		...output.flatMap((item, output_index) => [
			{ type: 'response.output_item.added', output_index, item },
			...text !== undefined && output_index === 0 ? [{ type: 'response.output_text.delta', item_id: item.id, output_index, content_index: 0, delta: text }] : [],
			{ type: 'response.output_item.done', output_index, item },
		]),
		{ type: 'response.completed', response },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** Pauses one simulated model request until the test submits steering through HTTP. */
function providerGate() {
	let entered!: () => void;
	let release!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const resumed = new Promise<void>(resolve => { release = resolve; });
	return { entered, release, started, resumed };
}

/** Registers a real user and returns the transport cookie for the test. */
async function register(server: FastifyInstance, email: string): Promise<string> {
	const response = await server.inject({ method: 'POST', url: '/api/register', headers: { origin }, payload: { name: 'Notes tester', email, password: 'fixture-password-123' } });
	expect(response.statusCode).toBe(201);
	return String(response.headers['set-cookie']).split(';')[0]!;
}

/** Saves and identifies an author-owned note through the normal HTTP route. */
async function createNote(server: FastifyInstance, cookie: string, payload: NotesConversations['note']): Promise<string> {
	const response = await server.inject({ method: 'POST', url: '/api/notes', headers: { origin, cookie }, payload });
	expect(response.statusCode).toBe(201);
	return response.json().note.id;
}

/** Adopts real raster bytes through the Notes attachment route. */
async function uploadNoteImage(server: FastifyInstance, cookie: string, note: string, image: NoteImage): Promise<string> {
	const response = await server.inject({
		method: 'POST', url: `/api/notes/${note}/attachments`, payload: Buffer.from(image.bytes),
		headers: { origin, cookie, 'content-type': image.mimeType, 'x-filename': image.name },
	});
	expect(response.statusCode, response.body).toBe(201);
	return response.json().attachment.id;
}

/** Checks that the Responses adapter sent private raster bytes on the matching user message. */
function expectImageInput(message: { content?: { type: string; image_url?: string }[] } | undefined) {
	const images = Array.isArray(message?.content) ? message.content.filter(part => part.type === 'input_image') : [];
	expect(images).toHaveLength(1);
	expect(images[0]?.image_url).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/]{16,}={0,2}$/);
}

it.skipIf(!contracts)('resumes a private Notes conversation after a failed turn and application restart', async () => {
	const fixture = JSON.parse(await readFile(join(contracts!, 'fixtures/notes-conversations.json'), 'utf8')) as NotesConversations;
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	vi.stubEnv('DB_HOST', process.env.TEST_DB_HOST || '127.0.0.1');
	vi.stubEnv('DB_PORT', process.env.TEST_DB_PORT || '3306');
	vi.stubEnv('DB_USER', process.env.TEST_DB_USER || 'root');
	vi.stubEnv('DB_PASSWORD', process.env.TEST_DB_PASSWORD || '');
	vi.stubEnv('DB_DATABASE', 'db3_app_test');
	vi.stubEnv('DB_TEST_DATABASE_PREFIX', 'db3_app_test');
	const notesFiles = await mkdtemp(join(tmpdir(), 'db3-notes-conversations-'));
	const config: StarterConfig = {
		name: 'Notes conversation test', origin, port: 3001, host: '127.0.0.1', production: false,
		notesFiles,
		auth: { googleClientId: '' }, ai: { apiKey: 'synthetic-only-key', model: fixture.usage.model },
	};
	const requests: string[] = [];
	let providerStarted!: () => void;
	let providerStopped!: () => void;
	const started = new Promise<void>(resolve => { providerStarted = resolve; });
	const stopped = new Promise<void>(resolve => { providerStopped = resolve; });
	const toolGate = providerGate();
	const answerGate = providerGate();
	/** Accepts only expected questions and requires history for the follow-up reply. */
	const provider: typeof fetch = async (_url, init) => {
		const payload = JSON.parse(String(init?.body)) as { input: { role?: string; type?: string; content?: { type: string; image_url?: string }[] }[]; instructions?: string };
		const lastUser = payload.input.filter(item => item.role === 'user').at(-1);
		const latest = JSON.stringify(lastUser);
		requests.push(latest);
		const wire = JSON.stringify(payload);
		if (!wire.includes(fixture.note.body) || !wire.includes(fixture.note.title)) throw new Error('missing private note context');
		if (latest.includes(fixture.first.message)) {
			expectImageInput(lastUser);
			return simulatedText(fixture.first.reply, 1, fixture.usage);
		}
		if (latest.includes(fixture.failure.message)) return Response.json({ error: { message: 'Simulated provider refusal.' } }, { status: 400 });
		if (latest.includes(fixture.followup.message) && wire.includes(fixture.first.reply) && wire.includes(fixture.failure.message)) {
			expectImageInput(payload.input.find(item => item.role === 'user' && JSON.stringify(item).includes(fixture.first.message)));
			return simulatedText(fixture.followup.reply, 2, fixture.usage, false);
		}
		if (latest.includes(fixture.queued.first.message) && !wire.includes(fixture.queued.followup.message)) return simulatedText(fixture.queued.first.reply, 3);
		if (latest.includes(fixture.queued.followup.message) && wire.includes(fixture.queued.first.reply)) return simulatedText(fixture.queued.followup.reply, 4);
		if (latest.includes(fixture.stop.active)) {
			return new Promise<Response>(resolve => {
				const timeout = setTimeout(() => resolve(simulatedText(fixture.stop.lateReply, 5)), 12_000);
				/** Attempts a late reply after the runtime has cancelled the simulated provider. */
				const cancelled = () => {
					clearTimeout(timeout);
					providerStopped();
					resolve(simulatedText(fixture.stop.lateReply, 5));
				};
				if (init?.signal?.aborted) cancelled();
				else init?.signal?.addEventListener('abort', cancelled, { once: true });
				providerStarted();
			});
		}
		if (latest.includes(fixture.stop.resume.message) && !wire.includes(fixture.stop.lateReply)) return simulatedText(fixture.stop.resume.reply, 6);
		const steering = fixture.steering;
		if (latest.includes(steering.prompt)) {
			expectImageInput(lastUser);
			toolGate.entered();
			await toolGate.resumed;
			return simulatedResponse({ type: 'function_call', id: 'fc_note', call_id: 'call_note', name: 'read_saved_note', arguments: '{}' }, 7, undefined, fixture.usage);
		}
		if (latest.includes(steering.inline)) {
			expectImageInput(lastUser);
			const output = payload.input.findIndex(item => item.type === 'function_call_output' && JSON.stringify(item).includes(fixture.note.body));
			const guidance = payload.input.findIndex(item => item.role === 'user' && JSON.stringify(item).includes(steering.inline));
			expect(output).toBeGreaterThanOrEqual(0);
			expect(guidance).toBe(output + 1);
			expect(payload.input.filter(item => item.role === 'user' && JSON.stringify(item).includes(steering.inline))).toHaveLength(1);
			expect(wire).not.toContain(steering.late);
			answerGate.entered();
			await answerGate.resumed;
			return simulatedText(steering.answer, 8, fixture.usage);
		}
		if (latest.includes(steering.late) && wire.includes(steering.answer)) {
			expectImageInput(lastUser);
			return simulatedText(steering.followupReply, 9);
		}
		throw new Error('missing resumed conversation history');
	};
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	try {
		database = await createGeneratedTestDatabase('starter_conversations');
		application = createApplication(config, { db: database.db, ai: { fetch: provider } });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		const owner = await register(server, 'owner@example.test');
		const stranger = await register(server, 'stranger@example.test');
		const note = await createNote(server, owner, fixture.note);
		const second = await createNote(server, owner, fixture.otherNote);
		const path = `/api/notes/${note}/conversation`;
		const image = await uploadNoteImage(server, owner, note, fixture.steering.image);
		const lateImage = await uploadNoteImage(server, owner, note, fixture.steering.lateImage);
		const otherImage = await uploadNoteImage(server, owner, second, fixture.steering.image);
		const initial = await server.inject({ method: 'POST', url: path, headers: { origin, cookie: owner }, payload: { message: fixture.first.message, files: [image] } });
		expect(initial.statusCode, initial.body).toBe(200);
		const first = initial.json();
		expect(first).toMatchObject({ conversationId: expect.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/), requestId: expect.any(String), text: fixture.first.reply });
		expect(await AiRequest.findByPk(first.requestId)).toMatchObject({ status: 'completed', parentAiRequest: null });
		const payload = { conversationId: first.conversationId as string, message: fixture.failure.message };
		const url = `${path}/${payload.conversationId}`;
		/** Reads the private normalized usage from the currently running Notes host. */
		const checkUsage = async (base: string, requestId: string, totals: Record<string, number | null>) => {
			const result = await server!.inject({ url: `${base}/runs/${requestId}/usage`, headers: { cookie: owner } });
			expect(result.statusCode, result.body).toBe(200);
			expect(result.json()).toEqual({ requestId, ...totals });
		};
		await checkUsage(url, first.requestId, fixture.usage.one);
		expect((await server.inject({ url: `${url}/runs/${first.requestId}/usage` })).statusCode).toBe(401);
		expect((await server.inject({ url: `${url}/runs/${first.requestId}/usage`, headers: { cookie: stranger } })).statusCode).toBe(404);
		expect((await server.inject({ url })).statusCode).toBe(401);
		expect((await server.inject({ url, headers: { cookie: stranger } })).statusCode).toBe(404);
		const otherPath = `/api/notes/${second}/conversation`;
		expect((await server.inject({ url: `${otherPath}/${payload.conversationId}/runs/${first.requestId}/usage`, headers: { cookie: owner } })).statusCode).toBe(404);
		expect((await server.inject({ url: `${otherPath}/${payload.conversationId}`, headers: { cookie: owner } })).statusCode).toBe(404);
		expect((await server.inject({ method: 'POST', url: otherPath, headers: { origin, cookie: owner }, payload })).statusCode).toBe(404);
		expect((await server.inject({ method: 'POST', url: path, headers: { origin, cookie: stranger }, payload })).statusCode).toBe(404);
		expect(requests).toHaveLength(1);
		expect((await server.inject({ method: 'POST', url: path, headers: { origin, cookie: owner }, payload })).statusCode).toBe(502);
		const attempts = await AiRequest.where({ conversation: payload.conversationId }).all();
		const failed = attempts.find(attempt => attempt.status === 'failed' && attempt.operation === 'agents.run.stream');
		expect(failed?.id).toBeTruthy();
		await checkUsage(url, String(failed?.id), fixture.usage.failed);
		await server.close();
		server = undefined;
		await application.close();
		application = createApplication(config, { db: database.db, ai: { fetch: provider } });
		server = await createServer(application, config);
		await checkUsage(url, first.requestId, fixture.usage.one);
		const resumed = await server.inject({ method: 'POST', url: path, headers: { origin, cookie: owner }, payload: { ...payload, message: fixture.followup.message } });
		expect(resumed.statusCode, resumed.body).toBe(200);
		expect(resumed.json()).toMatchObject({ conversationId: payload.conversationId, text: fixture.followup.reply });
		expect(resumed.json().requestId).not.toBe(first.requestId);
		await checkUsage(url, resumed.json().requestId, fixture.usage.unpriced);
		const history = await server.inject({ url, headers: { cookie: owner } });
		expect(history.statusCode).toBe(200);
		expect(history.json()).toMatchObject({ conversationId: payload.conversationId, messages: [
			{ role: 'user', text: fixture.first.message, files: [image] },
			{ role: 'assistant', text: fixture.first.reply },
			{ role: 'user', text: fixture.failure.message },
			{ role: 'user', text: fixture.followup.message },
			{ role: 'assistant', text: fixture.followup.reply },
		] });
		expect(requests).toHaveLength(3);

		const queuedPath = `${path}/queue`;
		const firstQueuedQuestion = { message: fixture.queued.first.message };
		const firstQueuedHeaders = { origin, cookie: owner, 'idempotency-key': 'notes-first' };
		const accepted = await server.inject({ method: 'POST', url: queuedPath, headers: firstQueuedHeaders, payload: firstQueuedQuestion });
		expect(accepted.statusCode, accepted.body).toBe(202);
		const head = accepted.json<QueuedReceipt>();
		const duplicate = await server.inject({ method: 'POST', url: queuedPath, headers: firstQueuedHeaders, payload: firstQueuedQuestion });
		expect(duplicate.statusCode, duplicate.body).toBe(202);
		expect(duplicate.json()).toEqual(head);
		const changed = await server.inject({ method: 'POST', url: queuedPath, headers: firstQueuedHeaders, payload: { message: fixture.queued.followup.message } });
		expect(changed.statusCode).toBe(409);
		const follow = await server.inject({
			method: 'POST', url: queuedPath, headers: { origin, cookie: owner, 'idempotency-key': 'notes-followup' },
			payload: { conversationId: head.conversationId, message: fixture.queued.followup.message },
		});
		expect(follow.statusCode, follow.body).toBe(202);
		const later = follow.json<QueuedReceipt>();
		expect(later).toMatchObject({ conversationId: head.conversationId });
		expect(later.requestId).not.toBe(head.requestId);
		expect(later.jobId).not.toBe(head.jobId);
		const status = `${path}/${head.conversationId}/runs/${head.requestId}`;
		const queuedState = await server.inject({ url: status, headers: { cookie: owner } });
		await checkUsage(`${path}/${head.conversationId}`, head.requestId, fixture.usage.empty);
		expect(queuedState.json()).toEqual({ ...head, status: 'queued', text: null });
		expect((await server.inject({ url: status, headers: { cookie: stranger } })).statusCode).toBe(404);
		expect((await server.inject({ url: `${otherPath}/${head.conversationId}/runs/${head.requestId}`, headers: { cookie: owner } })).statusCode).toBe(404);
		expect(requests).toHaveLength(3);

		await server.close();
		server = undefined;
		await application.close();
		application = createApplication(config, { db: database.db, ai: { fetch: provider } });
		server = await createServer(application, config);
		expect(await application.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
		expect(await application.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
		expect((await server.inject({ url: status, headers: { cookie: owner } })).json()).toEqual({
			...head, status: 'completed', text: fixture.queued.first.reply,
		});
		const laterStatus = `${path}/${later.conversationId}/runs/${later.requestId}`;
		expect((await server.inject({ url: laterStatus, headers: { cookie: owner } })).json()).toEqual({
			...later, status: 'completed', text: fixture.queued.followup.reply,
		});
		expect(requests).toHaveLength(5);

		/** Sends a queued question using the ordinary route and receipt contract. */
		const enqueue = async (message: string, key: string, id?: string): Promise<QueuedReceipt> => {
			const response = await server!.inject({
				method: 'POST', url: queuedPath, headers: { origin, cookie: owner, 'idempotency-key': key },
				payload: { message, ...id && { conversationId: id } },
			});
			expect(response.statusCode, response.body).toBe(202);
			return response.json<QueuedReceipt>();
		};
		const active = await enqueue(fixture.stop.active, 'stop-first');
		const pending = await enqueue(fixture.stop.pending, 'stop-followup', active.conversationId);
		const stopping = `${path}/${active.conversationId}/stop`;
		const worker = application.queue.workNextJob('default');
		try {
			await waitForSignal(started, 'provider did not start');
			expect((await server.inject({ method: 'POST', url: stopping, headers: { origin, cookie: stranger } })).statusCode).toBe(404);
			expect((await server.inject({ method: 'POST', url: `${otherPath}/${active.conversationId}/stop`, headers: { origin, cookie: owner } })).statusCode).toBe(404);
			for (let attempt = 0; attempt < 2; attempt++) {
				expect((await server.inject({ method: 'POST', url: stopping, headers: { origin, cookie: owner } })).statusCode).toBe(204);
			}
			await waitForSignal(stopped, 'provider did not receive the stop signal');
		} finally { await worker; }
		for (const receipt of [active, pending]) {
			const state = await server.inject({ url: `${path}/${receipt.conversationId}/runs/${receipt.requestId}`, headers: { cookie: owner } });
			expect(state.json()).toEqual({ ...receipt, status: 'cancelled', text: null });
		}
		expect(await enqueue(fixture.stop.active, 'stop-first')).toEqual(active);
		const resumedQueue = await enqueue(fixture.stop.resume.message, 'stop-resume', active.conversationId);
		for (let step = 0; step < 3 && await application.queue.workNextJob('default'); step++) {
			// Drain the cancelled follow-up and the new accepted turn.
		}
		const completed = await server.inject({ url: `${path}/${active.conversationId}/runs/${resumedQueue.requestId}`, headers: { cookie: owner } });
		expect(completed.json()).toEqual({ ...resumedQueue, status: 'completed', text: fixture.stop.resume.reply });
		const stoppedHistory = await server.inject({ url: `${path}/${active.conversationId}`, headers: { cookie: owner } });
		expect(stoppedHistory.json()).toMatchObject({ conversationId: active.conversationId, messages: [
			{ role: 'user', text: fixture.stop.active },
			{ role: 'user', text: fixture.stop.pending },
			{ role: 'user', text: fixture.stop.resume.message },
			{ role: 'assistant', text: fixture.stop.resume.reply },
		] });
		expect(requests).toHaveLength(7);

		const steering = fixture.steering;
		const interactiveResponse = await server.inject({ method: 'POST', url: queuedPath, headers: { origin, cookie: owner, 'idempotency-key': 'steering-root' }, payload: { message: steering.prompt, files: [image] } });
		expect(interactiveResponse.statusCode, interactiveResponse.body).toBe(202);
		const interactive = interactiveResponse.json<QueuedReceipt>();
		const conversation = `${path}/${interactive.conversationId}`;
		/** Steers the running turn through the authenticated Notes route. */
		const steer = (url: string, actor: string, key: string, message: string, files: string[] | null = [image]) => server!.inject({
			method: 'POST', url, headers: { origin, cookie: actor, 'idempotency-key': key }, payload: { message, files },
		});
		const steeringPath = `${conversation}/steer`;
		const confirmed = { accepted: true, requestId: interactive.requestId };
		const interactiveWorker = application.queue.workNextJob('default');
		try {
			await waitForSignal(toolGate.started, 'the first model call did not start');
			expect((await steer(steeringPath, stranger, 'inline', steering.inline)).statusCode).toBe(404);
			expect((await steer(`${otherPath}/${interactive.conversationId}/steer`, owner, 'inline', steering.inline)).statusCode).toBe(404);
			expect((await steer(steeringPath, owner, 'other-file', steering.inline, [otherImage])).statusCode).toBe(404);
			expect((await steer(steeringPath, owner, 'null-files', steering.inline, null)).statusCode).toBe(400);
			expect((await steer(steeringPath, owner, '', steering.inline)).statusCode).toBe(400);
			expect((await steer(steeringPath, owner, 'inline', steering.inline)).json()).toEqual(confirmed);
			expect((await steer(steeringPath, owner, 'inline', steering.late, [lateImage])).json()).toEqual(confirmed);
			toolGate.release();
			await waitForSignal(answerGate.started, 'the model did not read guidance after the tool');
			expect((await steer(steeringPath, owner, 'inline', steering.inline)).json()).toEqual(confirmed);
			expect((await steer(steeringPath, owner, 'late', steering.late, [lateImage])).json()).toEqual(confirmed);
			expect((await steer(steeringPath, owner, 'late', steering.late)).json()).toEqual(confirmed);
		} finally {
			toolGate.release();
			answerGate.release();
			await interactiveWorker;
		}
		expect(await interactiveWorker).toMatchObject({ status: 'succeeded' });
		await checkUsage(conversation, interactive.requestId, fixture.usage.two);
		expect(await application.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
		expect((await steer(steeringPath, owner, 'idle', steering.inline)).json()).toEqual({ accepted: false, requestId: null });
		const steeredHistory = await server.inject({ url: conversation, headers: { cookie: owner } });
		expect(steeredHistory.json()).toMatchObject({ conversationId: interactive.conversationId, messages: [
			{ role: 'user', text: steering.prompt, files: [image] },
			{ role: 'user', text: steering.inline, files: [image] },
			{ role: 'assistant', text: steering.answer },
			{ role: 'user', text: steering.late, files: [lateImage] },
			{ role: 'assistant', text: steering.followupReply },
		] });
		expect(requests).toHaveLength(10);
	} finally {
		try { await server?.close(); }
		finally {
			try { await application?.close(); }
			finally {
				try { await database?.destroy(); }
				finally {
					vi.unstubAllEnvs();
					await rm(notesFiles, { recursive: true, force: true });
				}
			}
		}
	}
});

/** Bounds a simulated provider lifecycle signal without checking in a loop. */
async function waitForSignal(signal: Promise<void>, message: string): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([signal, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), 8000); })]);
	} finally { clearTimeout(timer); }
}

type CompactionFixture = Record<'first' | 'later' | 'rotated', { message: string; reply: string }> & {
	model: string;
	threshold: number;
	windowTokens: number;
	context: Record<'compacting' | 'compacted' | 'first' | 'later' | 'rotated', AgentContextState>;
	note: NotesConversations['note'];
	checkpoint: SimulatedItem & { encrypted_content: string };
	reasoning: SimulatedItem & { encrypted_content: string };
	tool: SimulatedItem;
};

/** Lets the API observe a live compaction before the synthetic model emits its terminal frame. */
async function pauseAfterCompactionStarts(response: Response, resume: Promise<void>): Promise<Response> {
	const frames = (await response.text()).split('\n\n');
	const first = frames.splice(0, 2).join('\n\n') + '\n\n';
	const encoder = new TextEncoder();
	let cancelled = false;
	return new Response(new ReadableStream<Uint8Array>({
		start(controller) { controller.enqueue(encoder.encode(first)); },
		async pull(controller) {
			await resume;
			if (cancelled) return;
			controller.enqueue(encoder.encode(frames.join('\n\n')));
			controller.close();
		},
		cancel() { cancelled = true; },
	}), { headers: response.headers });
}

it.skipIf(!contracts)('preserves private compaction across a queued Notes follow-up and isolates provider accounts', async () => {
	const fixture = JSON.parse(await readFile(join(contracts!, 'fixtures/notes-compaction-v1.json'), 'utf8')) as CompactionFixture;
	const config: StarterConfig = {
		name: 'Notes compaction fixture', origin, port: 3001, host: '127.0.0.1', production: false,
		auth: { googleClientId: '' }, ai: { apiKey: 'context-fixture-original', model: fixture.model },
		compactAfterTokens: fixture.threshold, contextWindowTokens: fixture.windowTokens,
	};
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	const gate = providerGate();
	const afterCompaction = providerGate();
	let calls = 0;
	/** Supplies a distinct per-call input count so totals cannot pass the indicator test. */
	const textWithContext = (text: string, index: number, input: number) => simulatedText(text, index, {
		model: fixture.model,
		tokens: { inputTokens: input, outputTokens: 5, totalTokens: input + 5, cachedTokens: 0, reasoningTokens: 0, cacheWriteTokens: 0 },
	});
	/** Observes the real SDK's compacted prefix, tool exchange and account selection. */
	const provider: typeof fetch = async (_input, init) => {
		const payload = JSON.parse(String(init?.body));
		expect(payload).toMatchObject({ model: fixture.model, store: false, include: ['reasoning.encrypted_content'], context_management: [{ type: 'compaction', compact_threshold: fixture.threshold }] });
		const wire = JSON.stringify(payload.input);
		const index = calls++;
		if (index === 0) {
			expect(wire).toContain(fixture.first.message);
			expect(wire).not.toContain(fixture.later.message);
			expect(wire).not.toContain(fixture.checkpoint.encrypted_content);
			gate.entered();
			return pauseAfterCompactionStarts(simulatedResponse([fixture.checkpoint, fixture.reasoning, fixture.tool], 90), gate.resumed);
		}
		if (index === 1 || index === 2) {
			expect(payload.input[0]).toMatchObject(fixture.checkpoint);
			expect(payload.input[1]).toMatchObject(fixture.reasoning);
			expect(wire).not.toContain(fixture.first.message);
			expect(wire.split(fixture.checkpoint.encrypted_content)).toHaveLength(2);
			expect(wire.split('function_call_output')).toHaveLength(2);
			expect(wire).toContain(fixture.note.body);
			if (index === 1) {
				expect(wire).not.toContain(fixture.later.message);
				afterCompaction.entered();
				await afterCompaction.resumed;
				return textWithContext(fixture.first.reply, 91, fixture.context.first.inputTokens!);
			}
			expect(wire.split(fixture.later.message)).toHaveLength(2);
			expect(wire).toContain(fixture.first.reply);
			return textWithContext(fixture.later.reply, 92, fixture.context.later.inputTokens!);
		}
		expect(index).toBe(3);
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer context-fixture-rotated');
		expect(wire).not.toContain(fixture.checkpoint.encrypted_content);
		expect(wire).not.toContain(fixture.reasoning.encrypted_content);
		expect(wire).toContain(fixture.first.message);
		expect(wire).toContain(fixture.later.reply);
		return simulatedText(fixture.rotated.reply, 93, null);
	};
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	let firstWork: Promise<unknown> | undefined;
	/** Reopens the application without copying any in-memory agent state. */
	const restart = async (apiKey: string) => {
		await server?.close();
		await application?.close();
		const settings = apiKey === 'context-fixture-rotated' ? { ...config, contextWindowTokens: 0 } : config;
		application = createApplication(settings, { db: database!.db, ai: { apiKey, fetch: provider } });
		server = await createServer(application, settings);
		return server;
	};
	try {
		database = await createGeneratedTestDatabase('starter_compaction');
		application = createApplication(config, { db: database.db, ai: { fetch: provider } });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		const owner = await register(server, 'compaction-owner@example.test');
		const stranger = await register(server, 'compaction-stranger@example.test');
		const note = await createNote(server, owner, fixture.note);
		const path = `/api/notes/${note}/conversation`;
		const headers = { origin, cookie: owner };
		/** Admits a genuine Notes queue delivery for the active caller. */
		const enqueue = async (message: string, conversationId?: string) => {
			const reply = await server!.inject({ method: 'POST', url: `${path}/queue`, headers, payload: { message, conversationId } });
			expect(reply.statusCode, reply.body).toBe(202);
			return reply.json() as QueuedReceipt;
		};
		const first = await enqueue(fixture.first.message);
		const historyPath = `${path}/${first.conversationId}`;
		/** Checks the same scoped snapshot exposed to Notes clients. */
		const expectContext = async (want: AgentContextState | null) => {
			const history = await server!.inject({ method: 'GET', url: historyPath, headers });
			expect(history.statusCode, history.body).toBe(200);
			expect(history.json().context).toEqual(want);
		};
		await expectContext(null);
		firstWork = application.queue.workNextJob('default');
		await waitForSignal(gate.started, 'The compacting model call did not start.');
		await vi.waitFor(() => expectContext(fixture.context.compacting), { timeout: 5000 });
		const later = await enqueue(fixture.later.message, first.conversationId);
		gate.release();
		await waitForSignal(afterCompaction.started, 'The post-compaction model call did not start.');
		await expectContext(fixture.context.compacted);
		afterCompaction.release();
		expect(await firstWork).toMatchObject({ status: 'succeeded' });
		await expectContext(fixture.context.first);
		await restart('context-fixture-original');
		await expectContext(fixture.context.first);
		expect(await application!.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
		await expectContext(fixture.context.later);
		const completed = await server!.inject({ method: 'GET', url: `${historyPath}/runs/${later.requestId}`, headers });
		expect(completed.json()).toMatchObject({ status: 'completed', text: fixture.later.reply });
		const history = await server!.inject({ method: 'GET', url: historyPath, headers });
		expect(history.statusCode, history.body).toBe(200);
		expect(history.body).not.toContain(fixture.checkpoint.encrypted_content);
		expect(history.body).not.toContain(fixture.reasoning.encrypted_content);
		for (const text of [fixture.first.message, fixture.first.reply, fixture.later.message, fixture.later.reply]) {
			expect(history.body.split(text)).toHaveLength(2);
		}
		expect((await server!.inject({ method: 'GET', url: historyPath, headers: { origin, cookie: stranger } })).statusCode).toBe(404);
		await restart('context-fixture-rotated');
		const rotated = await server!.inject({ method: 'POST', url: path, headers, payload: { message: fixture.rotated.message, conversationId: first.conversationId } });
		expect(rotated.statusCode, rotated.body).toBe(200);
		expect(rotated.json()).toMatchObject({ text: fixture.rotated.reply });
		await expectContext(fixture.context.rotated);
		expect(calls).toBe(4);
	} finally {
		gate.release();
		afterCompaction.release();
		try { await firstWork; }
		finally {
			try { await server?.close(); }
			finally {
				try { await application?.close(); }
				finally { await database?.destroy(); vi.unstubAllEnvs(); }
			}
		}
	}
});

type DocumentConversations = Record<'first' | 'queued' | 'rotated' | 'removed', { message: string; reply: string }> & {
	note: NotesConversations['note'];
	file: { name: string; mimeType: string; contents: string };
	image: NoteImage;
	rowRead: { input: { sheet: string | null; from: number; count: number }; want: unknown };
};

it.skipIf(!contracts)('reuses private provider documents across Notes workers and isolates provider accounts', async () => {
	const fixture = JSON.parse(await readFile(join(contracts!, 'fixtures/notes-documents-v1.json'), 'utf8')) as DocumentConversations;
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	vi.stubEnv('DB_HOST', process.env.TEST_DB_HOST || '127.0.0.1');
	vi.stubEnv('DB_PORT', process.env.TEST_DB_PORT || '3306');
	vi.stubEnv('DB_USER', process.env.TEST_DB_USER || 'root');
	vi.stubEnv('DB_PASSWORD', process.env.TEST_DB_PASSWORD || '');
	vi.stubEnv('DB_DATABASE', 'db3_app_test');
	vi.stubEnv('DB_TEST_DATABASE_PREFIX', 'db3_app_test');
	const notesFiles = await mkdtemp(join(tmpdir(), 'db3-notes-documents-'));
	const config: StarterConfig = {
		name: 'Notes document fixture', origin, port: 3001, host: '127.0.0.1', production: false, notesFiles,
		auth: { googleClientId: '' }, ai: { apiKey: 'fixture-first', model: 'test-model' },
	};
	const accounts = ['fixture-first', 'fixture-rotated'];
	const uploads: string[] = [];
	const exchanges = [fixture.first, fixture.queued, fixture.queued, fixture.rotated, fixture.removed];
	let providerCalls = 0;
	let documentId: string;
	let unattachedId: string;
	/** Enforces the real multipart and Responses input contracts without using an external model. */
	const provider: typeof fetch = async (url, init) => {
		const account = new Headers(init?.headers).get('authorization')?.slice('Bearer '.length) ?? '';
		expect(accounts).toContain(account);
		if (String(url).endsWith('/files')) {
			let upload = '';
			for await (const chunk of init!.body as ReadableStream<Uint8Array>) upload += Buffer.from(chunk).toString();
			expect(upload).toContain('name="purpose"\r\n\r\nuser_data');
			expect(upload).toContain(`filename="${fixture.file.name}"\r\nContent-Type: ${fixture.file.mimeType}\r\n\r\n${fixture.file.contents}`);
			uploads.push(account);
			return Response.json({ id: `file-${account}`, object: 'file', bytes: fixture.file.contents.length, created_at: 1, filename: fixture.file.name, purpose: 'user_data' });
		}
		expect(String(url)).toMatch(/\/responses$/);
		const payload = JSON.parse(String(init?.body)) as {
			input: { role?: string; content?: unknown; type?: string; call_id?: string; output?: string | { text: string } }[];
			tools: { name: string }[];
		};
		const index = providerCalls++;
		const exchange = exchanges[index]!;
		expect(account).toBe(accounts[index < 3 ? 0 : 1]);
		expect(JSON.stringify(payload.input.filter(item => item.role === 'user').at(-1))).toContain(exchange.message);
		const wire = JSON.stringify(payload.input);
		expect(wire).not.toContain('file_data');
		if (index === 4) {
			expect(wire).toContain('can no longer be shown');
			expect(wire).not.toContain('file-fixture-');
		} else {
			expect(wire).toContain(`"type":"input_file","file_id":"file-${account}"`);
			expect(wire).not.toContain(`file-${account === accounts[0] ? accounts[1] : accounts[0]}`);
			expect(wire.indexOf('"type":"input_image"')).toBeGreaterThan(wire.indexOf('"type":"input_file"'));
		}
		if (index === 1) {
			expect(payload.tools.some(tool => tool.name === 'read_attached_rows')).toBe(true);
			expect(wire).toContain('Call read_attached_rows');
			const calls = [['attached-rows', documentId], ['unattached-rows', unattachedId]].map(([callId, file]) => ({
				type: 'function_call', id: `fc_${callId}`, call_id: callId, name: 'read_attached_rows',
				arguments: JSON.stringify({ ...fixture.rowRead.input, file }),
			}));
			return simulatedResponse(calls, 70 + index);
		}
		if (index === 2) {
			const results = Object.fromEntries(payload.input.filter(item => item.type === 'function_call_output').map(item => [
				item.call_id, JSON.parse(typeof item.output === 'string' ? item.output : item.output!.text),
			]));
			expect(results).toEqual({
				'attached-rows': fixture.rowRead.want,
				'unattached-rows': { error: 'No file with that id is attached to this conversation.' },
			});
		}
		return simulatedText(exchange.reply, 70 + index);
	};
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	let server: FastifyInstance | undefined;
	/** Reopens web and worker services against the same private disk and database. */
	const restart = async (apiKey: string) => {
		await server?.close();
		server = undefined;
		await application?.close();
		application = createApplication(config, { db: database!.db, ai: { apiKey, fetch: provider } });
		await application.db.migrations.migrate();
		server = await createServer(application, config);
		return server;
	};
	try {
		database = await createGeneratedTestDatabase('starter_documents');
		const first = await restart(accounts[0]!);
		const owner = await register(first, 'document-owner@example.test');
		const note = await createNote(first, owner, fixture.note);
		const other = await createNote(first, owner, { ...fixture.note, title: 'Another note' });
		const path = `/api/notes/${note}/conversation`;
		const headers = { origin, cookie: owner };
		/** Adopts a document via the same streaming route used by application clients. */
		const upload = async (noteId: string, contentType = fixture.file.mimeType, status = 201) => {
			const result = await first.inject({
				method: 'POST', url: `/api/notes/${noteId}/attachments`, payload: Buffer.from(fixture.file.contents),
				headers: { ...headers, 'content-type': contentType, 'x-filename': fixture.file.name },
			});
			expect(result.statusCode, result.body).toBe(status);
			return result.json().attachment?.id as string | undefined;
		};
		const file = (await upload(note))!;
		documentId = file;
		unattachedId = (await upload(note))!;
		const image = await uploadNoteImage(first, owner, note, fixture.image);
		const files = [file, image];
		const foreign = (await upload(other))!;
		await upload(note, 'application/pdf', 400);
		expect((await first.inject({ method: 'POST', url: path, headers, payload: { message: fixture.first.message, files: [foreign] } })).statusCode).toBe(404);
		expect(providerCalls).toBe(0);
		const answer = await first.inject({ method: 'POST', url: path, headers, payload: { message: fixture.first.message, files } });
		expect(answer.statusCode, answer.body).toBe(200);
		expect(answer.json().text).toBe(fixture.first.reply);
		const conversationId: string = answer.json().conversationId;
		const conversation = `${path}/${conversationId}`;

		const restarted = await restart(accounts[0]!);
		const queued = await restarted.inject({ method: 'POST', url: `${path}/queue`, headers, payload: { message: fixture.queued.message, conversationId } });
		expect(queued.statusCode, queued.body).toBe(202);
		expect(await application!.queue.workNextJob('default')).toMatchObject({ status: 'succeeded' });
		const settled = await restarted.inject({ url: `${conversation}/runs/${queued.json().requestId}`, headers });
		expect(settled.json()).toMatchObject({ status: 'completed', text: fixture.queued.reply });
		expect(uploads).toEqual([accounts[0]]);

		const rotated = await restart(accounts[1]!);
		const withOtherKey = await rotated.inject({ method: 'POST', url: path, headers, payload: { message: fixture.rotated.message, conversationId } });
		expect(withOtherKey.statusCode, withOtherKey.body).toBe(200);
		expect(withOtherKey.json().text).toBe(fixture.rotated.reply);
		const deleted = await rotated.inject({ method: 'DELETE', url: `/api/notes/${note}/attachments/${file}`, headers });
		expect(deleted.statusCode, deleted.body).toBe(204);
		const unavailable = await rotated.inject({ method: 'POST', url: path, headers, payload: { message: fixture.removed.message, conversationId } });
		expect(unavailable.statusCode, unavailable.body).toBe(200);
		expect(unavailable.json().text).toBe(fixture.removed.reply);
		expect(uploads).toEqual(accounts);
		expect(providerCalls).toBe(5);
		const history = await rotated.inject({ url: conversation, headers });
		expect(history.json().messages[0]).toEqual({ role: 'user', text: fixture.first.message, files });
		expect(history.body).not.toContain('file-fixture-');
	} finally {
		try { await server?.close(); }
		finally {
			try { await application?.close(); }
			finally {
				try { await database?.destroy(); }
				finally { vi.unstubAllEnvs(); await rm(notesFiles, { recursive: true, force: true }); }
			}
		}
	}
}, 35_000);

it.skipIf(!contracts)('runs Notes agent code overrides with real tool execution and history', async () => {
	const fixture = JSON.parse(await readFile(join(contracts!, 'fixtures/defined-agents-v1.json'), 'utf8'));
	const { run } = fixture;
	const sample = await new FileAgentDefinitionStore(fileURLToPath(new URL('../db3/agents/', import.meta.url))).read(fixture.name);
	expect(sample).not.toBeNull();
	const directory = await mkdtemp(join(tmpdir(), 'db3-file-agent-'));
	const files = new FileAgentDefinitionStore(join(directory, 'db3/agents'));
	const config: StarterConfig = {
		name: 'File agents', origin, production: false, port: 3001, host: '127.0.0.1',
		auth: { googleClientId: '' }, ai: { apiKey: 'fixture-key', model: 'fixture-default-model' },
	};
	let calls = 0;
	/** Verifies the real Responses request before supplying a deterministic provider reply. */
	const provider: typeof fetch = async (_input, init) => {
		const request = JSON.parse(String(init?.body));
		expect(request).toMatchObject({ model: run.model, reasoning: { effort: run.reasoningEffort } });
		expect(request.instructions).toBe(run.instructions + run.overlaySuffix);
		expect(request.tools.map((tool: { name: string }) => tool.name)).toEqual([run.tool]);
		calls++;
		if (calls === 1) {
			expect(JSON.stringify(request.input)).toContain(run.prompt);
			return simulatedResponse({ type: 'function_call', id: 'fc_count', call_id: 'word-count', name: run.tool, arguments: JSON.stringify(run.arguments) }, 61);
		}
		expect(calls).toBe(2);
		const result = request.input.find((item: { type: string; call_id?: string }) => item.type === 'function_call_output' && item.call_id === 'word-count');
		expect(JSON.parse(result.output)).toEqual(run.result);
		return simulatedText(run.reply, 62);
	};
	let database: Awaited<ReturnType<typeof createGeneratedTestDatabase>> | undefined;
	let application: ReturnType<typeof createApplication> | undefined;
	vi.stubEnv('DB_CONNECTION', 'mariadb');
	try {
		await cp(new URL('../server/database/', import.meta.url), join(directory, 'server/database'), { recursive: true });
		const written = await files.write({
			definition: {
				...sample!.definition, model: run.model, reasoningEffort: run.reasoningEffort, maxTurns: run.maxTurns,
				tools: [{ kind: 'function', name: run.extraTool }, ...sample!.definition.tools],
			},
			instructions: sample!.instructions,
		}, { expectedRevision: null });
		database = await createGeneratedTestDatabase('starter_file_agent');
		application = createApplication(config, { directory, db: database.db, ai: { fetch: provider } });
		await application.db.migrations.migrate();
		const session = await application.auth.registerWithPassword({
			name: 'File agent owner', email: 'file-agent-owner@example.test', password: 'fixture-password-123',
		});
		registerAgentTools([noteWordCount, defineTool({ ...noteWordCount, name: run.extraTool })]);
		const context = { ...run.context, user: session.user.id!, scope: 'file-note-review' };
		const review = new NoteReview(context);
		const result = await review.run(run.prompt);
		expect(result?.finalOutput).toBe(run.reply);
		expect(calls).toBe(2);
		expect(await application.ai.models.conversation.findByPk(result!.conversationId)).toMatchObject({ agent: fixture.name });
		expect(await application.ai.models.message.where({
			conversation: result!.conversationId, role: 'assistant', content: run.reply,
		}).count()).toBe(1);
		await files.write({ definition: written.definition, instructions: run.editedInstructions }, { expectedRevision: written.revision });
		const reloaded = await files.read(fixture.name);
		expect(reloaded?.instructions).toBe(run.editedInstructions + '\n');
		expect(reloaded?.revision).not.toBe(written.revision);
		expect(await new NoteReview(context).instructions()).toBe(run.editedInstructions + run.overlaySuffix);
		expect(await review.instructions()).toBe(run.instructions + run.overlaySuffix);
	} finally {
		try { await application?.close(); }
		finally {
			try { await database?.destroy(); }
			finally {
				vi.unstubAllEnvs();
				await rm(directory, { recursive: true, force: true });
			}
		}
	}
});
