import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '@db3.ai/app/server';
import { AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation, agentConversationTimeline, registerQueuedAgent, AgentRunJob } from '@db3.ai/app/ai';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { QueuedJob, FailedJob } from '@db3.ai/app/queue';
import { HelpAgent } from '../examples/HelpAgent';
import { Conversation } from '../examples/Conversation';

/** A chat agent that ends with a report at its turn limit. */
class ReportingHelpAgent extends HelpAgent {
	protected override readonly reportAtTurnLimit = true;
}

let database: GeneratedTestDatabase;
let application: App;
let storageRoot: string;
const fetch = vi.fn<typeof globalThis.fetch>();

/** Supplies deterministic Responses API SSE while exercising the real SDK and framework. */
function streamResponse(output: unknown[], text = '', model = 'test-model', serviceTier?: string): Response {
	const response = { id: `resp_${output.length}_${text.length}`, object: 'response', created_at: 1, model, service_tier: serviceTier, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
	const events: Record<string, unknown>[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }];
	for (const [index, item] of output.entries()) {
		events.push({ type: 'response.output_item.added', output_index: index, item });
		if (text) events.push({ type: 'response.output_text.delta', item_id: 'msg_test', output_index: index, content_index: 0, delta: text });
		events.push({ type: 'response.output_item.done', output_index: index, item });
	}
	events.push({ type: 'response.completed', response });
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** Completes one real SDK model turn with a deterministic assistant message. */
function textStream(text = 'Use the settings page.', model = 'test-model') {
	return streamResponse([{ type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], text, model);
}

beforeAll(async () => {
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	vi.stubEnv('OPENROUTER_API_KEY', 'synthetic-router-key');
	database = await createGeneratedTestDatabase('ai_progress');
	storageRoot = await mkdtemp(join(tmpdir(), 'db3-ai-progress-'));
	application = new App({ db: database.db, ai: { apiKey: 'synthetic-test-key', model: 'test-model', fetch, models: { conversation: Conversation } }, queue: { driver: 'database', queueMonitor: false }, storage: { disks: { local: { driver: 'local', root: storageRoot } } } });
	await application.db.install(Conversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation, QueuedJob, FailedJob);
	await application.storage.put('help.md', 'Change your password on the settings page.');
	application.queue.registerJob(AgentRunJob);
	registerQueuedAgent('HelpAgent', HelpAgent);
});

beforeEach(async () => {
	fetch.mockReset();
	await AiRateLimitReservation.query().delete();
	await AiRateLimitBucket.query().delete();
	await QueuedJob.query().delete();
	await FailedJob.query().delete();
	await AiMessage.query().delete();
	await AiRequest.query().delete();
	await Conversation.query().delete();
});

afterAll(async () => {
	try { await application?.close(); } finally {
		await database?.destroy();
		if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
});

/** An agent keeps the person informed while it works, and a turn limit ends with a report. */
describe('Agent progress updates', () => {
	it('asks a reporting agent to report on the last of its eight turns', async () => {
		for (let turn = 1; turn <= 7; turn++) {
			fetch.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: `fc_limited_${turn}`, call_id: `call_limited_${turn}`, name: 'read_help_guide', arguments: '{}' }]));
		}
		fetch.mockResolvedValueOnce(textStream('Read the guide seven times; the summary is still left.'));
		const result = await new ReportingHelpAgent({ guidePath: 'help.md' }).run('Research the guide.');
		expect(result.finalOutput).toBe('Read the guide seven times; the summary is still left.');
		expect(fetch).toHaveBeenCalledTimes(8);
		expect(String(fetch.mock.calls[6][1]?.body)).not.toContain('last step this turn may take');
		expect(String(fetch.mock.calls[7][1]?.body)).toContain('This is the last step this turn may take (8). Do not call any tools.');
	});

	it('ends with a report rather than an error when the last turn still calls a tool', async () => {
		for (let turn = 1; turn <= 8; turn++) {
			fetch.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: `fc_limited_${turn}`, call_id: `call_limited_${turn}`, name: 'read_help_guide', arguments: '{}' }]));
		}
		const events: string[] = [];
		const result = await new ReportingHelpAgent({ guidePath: 'help.md' }).stream('Research the guide.', event => { events.push(event.type); });
		expect(result?.finalOutput).toBe('I stopped after 8 steps, the most one turn may take, before I finished. Say "continue" and I\'ll carry on from where I stopped.');
		expect(events).not.toContain('run.error');
		expect(fetch).toHaveBeenCalledTimes(8);
		const saved = await AiMessage.query().where('conversation', result!.conversationId).where('role', 'assistant').all();
		expect(saved.map(message => message.content)).toEqual([result!.finalOutput]);
	});

	it('keeps each update the model gives between tools as its own message, in place', async () => {
		fetch.mockResolvedValueOnce(updateThenTool('Reading the guide first.', 'call_update_1'))
			.mockResolvedValueOnce(updateThenTool('Found the password section; checking it again.', 'call_update_2'))
			.mockResolvedValueOnce(textStream('Change it on the settings page.'));
		const result = await new HelpAgent({ guidePath: 'help.md' }).stream('Where do I change my password?', () => {});
		expect(result?.finalOutput).toBe('Change it on the settings page.');
		const messages = await AiMessage.query().where('conversation', result!.conversationId).orderBy('sequence', 'asc').all();
		const shown = agentConversationTimeline(messages).map(item => item.kind === 'message' ? `${item.role}: ${item.content}` : item.kind === 'tool' ? `tool ${item.state}` : item.kind);
		expect(shown.filter(entry => entry !== 'prompt_context')).toEqual([
			'user: Where do I change my password?',
			'assistant: Reading the guide first.',
			'tool success',
			'assistant: Found the password section; checking it again.',
			'tool success',
			'assistant: Change it on the settings page.',
		]);
		expect(messages.find(message => message.content === 'Reading the guide first.')?.metadata).toMatchObject({ eventType: 'assistant_update' });
	});

	it('keeps an update whole when the tool starts before a slow listener has read its text', async () => {
		fetch.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: 'fc_slow_0', call_id: 'call_slow_0', name: 'read_help_guide', arguments: '{}' }]))
			.mockResolvedValueOnce(updateThenTool('Read it once; reading the password part again.', 'call_slow_1'))
			.mockResolvedValueOnce(textStream('Change it on the settings page.'));
		// The listener is slow on the first tool, so the SDK runs ahead and starts the second
		// tool before the stream has delivered the words that came before it.
		const result = await new HelpAgent({ guidePath: 'help.md' }).stream('Where do I change my password?', async event => {
			if (event.type.startsWith('tool.')) await new Promise(resolve => setTimeout(resolve, 200));
		});
		const messages = await AiMessage.query().where('conversation', result!.conversationId).orderBy('sequence', 'asc').all();
		const shown = agentConversationTimeline(messages).map(item => item.kind === 'message' ? `${item.role}: ${item.content}` : item.kind === 'tool' ? `tool ${item.state}` : item.kind);
		expect(shown.filter(entry => entry !== 'prompt_context')).toEqual([
			'user: Where do I change my password?',
			'tool success',
			'assistant: Read it once; reading the password part again.',
			'tool success',
			'assistant: Change it on the settings page.',
		]);
	});

	it('asks for an update when the person has heard nothing for progressUpdateSeconds', async () => {
		fetch.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: 'fc_quiet_1', call_id: 'call_quiet_1', name: 'read_help_guide', arguments: '{}' }]))
			.mockResolvedValueOnce(updateThenTool('Read the guide; now checking the settings page.', 'call_quiet_2'))
			.mockResolvedValueOnce(textStream('Done.'));
		const now = vi.spyOn(Date, 'now');
		let clock = 1_000_000;
		now.mockImplementation(() => clock += 31_000);
		try {
			await new ProgressHelpAgent({ guidePath: 'help.md' }).stream('Research the guide.', () => {});
		} finally { now.mockRestore(); }
		expect(String(fetch.mock.calls[0][1]?.body)).not.toContain('has not heard from you');
		expect(String(fetch.mock.calls[1][1]?.body)).toContain('The person has not heard from you for about');
		// The note is for one call only and never joins saved history.
		expect(JSON.parse(String(fetch.mock.calls[2][1]?.body)).input.filter((item: { content?: unknown }) => String(item.content).includes('has not heard from you'))).toHaveLength(1);
		expect(await AiMessage.query().where('content', 'like', '%has not heard from you%').count()).toBe(0);
	});
});

/** A model response that tells the person what it is doing, then calls the help guide tool. */
function updateThenTool(text: string, callId: string): Response {
	const message = { type: 'message', id: `msg_${callId}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const call = { type: 'function_call', id: `fc_${callId}`, call_id: callId, name: 'read_help_guide', arguments: '{}' };
	const response = { id: `resp_${callId}`, object: 'response', created_at: 1, model: 'test-model', status: 'completed', output: [message, call], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item: message },
		{ type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: text },
		{ type: 'response.output_item.done', output_index: 0, item: message },
		{ type: 'response.output_item.added', output_index: 1, item: call },
		{ type: 'response.output_item.done', output_index: 1, item: call },
		{ type: 'response.completed', response },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** Asks for an update after 30 quiet seconds. */
class ProgressHelpAgent extends HelpAgent {
	protected override readonly progressUpdateSeconds = 30;
}

