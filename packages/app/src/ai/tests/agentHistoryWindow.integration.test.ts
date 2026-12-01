import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { Agent, AiConversation, AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation, type AgentTool } from '@db3.ai/app/ai';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';

/** Agent with the default 50-item earlier-conversation window. */
class HistoryAgent extends Agent {
	/** Keeps the provider request deterministic. */
	instructions(): string { return 'Answer briefly.'; }
	/** Tool rows are written directly; no tool runs. */
	protected tools(): AgentTool[] { return []; }
}

let database: GeneratedTestDatabase;
let application: App;
const fetch = vi.fn<typeof globalThis.fetch>();

/** Completes one real SDK model turn with a deterministic assistant message. */
function textStream(text: string): Response {
	const item = { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const response = { id: 'resp_test', object: 'response', created_at: 1, model: 'test-model', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

beforeAll(async () => {
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	database = await createGeneratedTestDatabase('ai_history_window');
	application = new App({ db: database.db, ai: { apiKey: 'synthetic-test-key', model: 'test-model', rateLimiter: false, fetch } });
	await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation);
});

beforeEach(() => { fetch.mockReset(); });

afterAll(async () => {
	try { await application?.close(); } finally {
		await database?.destroy();
		vi.unstubAllEnvs();
	}
});

it('never replays a tool result whose call fell outside the earlier-conversation window', async () => {
	fetch.mockResolvedValueOnce(textStream('First answer.'));
	const first = await new HistoryAgent({}).run('Research everything.');
	const assistant = (await AiMessage.where({ conversation: first.conversationId }).all()).find(message => message.role === 'assistant')!;
	assistant.assign({ sequence: 1000 });
	await assistant.save();
	// 1 user + 30 call/result pairs + 1 assistant = 62 items; the 50-item window cuts after call 5.
	for (let index = 0; index < 30; index++) {
		for (const state of ['calling', 'success'] as const) {
			await AiMessage.create({ conversation: first.conversationId, aiRequest: first.aiRequestId, role: 'tool',
				sequence: 10 + index * 2 + (state === 'success' ? 1 : 0), toolCallId: `call_${index}`, toolName: 'lookup', toolState: state,
				contentJson: { state, arguments: {}, result: state === 'success' ? `Evidence ${index}` : undefined } }).save();
		}
	}

	fetch.mockResolvedValueOnce(textStream('Second answer.'));
	await new HistoryAgent({ conversationId: first.conversationId }).run('Continue.');

	const input: Array<{ type: string; call_id?: string }> = JSON.parse(String(fetch.mock.calls[1][1]?.body)).input;
	const called = new Set<string>();
	for (const item of input) {
		if (item.type === 'function_call') called.add(item.call_id!);
		if (item.type === 'function_call_output') expect(called.has(item.call_id!), `${item.call_id} has no call`).toBe(true);
	}
	expect(input.some(item => item.type === 'function_call_output' && item.call_id === 'call_5')).toBe(false);
	expect(input.some(item => item.type === 'function_call_output' && item.call_id === 'call_29')).toBe(true);
});
