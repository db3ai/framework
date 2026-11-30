import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Agent, AiConversation, AiMemory, AiMessage, AiRateLimitBucket, AiRequest, deleteMemory, listMemories, saveMemory, type AgentTool } from '@db3.ai/app/ai';

/** Instructions of the last request the provider received. */
let lastRequest: { instructions?: string; tools?: { name?: string }[] } = {};

/** An agent that keeps notes about one project. */
class NotingAgent extends Agent {
	changes = 0;
	/** Plain instructions so the memory section is easy to find. */
	instructions(): string { return 'Help with the project.'; }
	/** No own tools; the framework adds the memory tools. */
	protected tools(): AgentTool[] { return []; }
	/** Notes about the shop project. */
	protected override memoryScope(): string { return 'project:shop'; }
	/** Counts saves the way an app would tell its open pages. */
	protected override async onMemoryChanged(): Promise<void> { this.changes++; }
}

describe('agent memory', () => {
	let database: GeneratedTestDatabase;
	let application: App;
	const fetch = vi.fn<typeof globalThis.fetch>();

	beforeAll(async () => {
		vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
		database = await createGeneratedTestDatabase('agent_memory');
		application = new App({ db: database.db, ai: { apiKey: 'synthetic-test-key', model: 'test-model', rateLimiter: false, fetch } });
		await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiMemory);
	});
	beforeEach(async () => {
		fetch.mockReset();
		for (const Model of [AiMessage, AiRequest, AiConversation, AiMemory]) await Model.query().delete();
	});
	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); vi.unstubAllEnvs(); }
	});

	it('saves one note per subject, lists the newest first and deletes', async () => {
		await saveMemory('project:shop', 'Brand colours', 'Teal #0d9488.');
		await saveMemory('project:shop', ' Brand   colours ', 'Teal #0f766e, darker.');
		await saveMemory('project:blog', 'Brand colours', 'Red.');
		expect(await listMemories('project:shop')).toEqual([expect.objectContaining({ subject: 'Brand colours', content: 'Teal #0f766e, darker.', conversation: null })]);
		await expect(saveMemory('project:shop', ' ', 'x')).rejects.toMatchObject({ statusCode: 400 });
		expect(await deleteMemory('project:shop', 'Brand colours')).toBe(true);
		expect(await listMemories('project:shop')).toEqual([]);
		expect(await listMemories('project:blog')).toHaveLength(1);
	});

	it('shows the notes in the instructions and lets the model save one', async () => {
		await saveMemory('project:shop', 'Payments', 'Stripe Checkout, test mode.');
		await saveMemory('project:blog', 'Payments', 'None.');
		let call = 0;
		fetch.mockImplementation(async (_url, init) => {
			lastRequest = JSON.parse(String(init?.body ?? '{}'));
			call++;
			return call === 1
				? streamed({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'memory_save', arguments: JSON.stringify({ subject: 'Brand colours', content: 'Teal.' }), status: 'completed' })
				: streamed({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Saved.', annotations: [] }] });
		});
		const agent = new NotingAgent({ user: 'member', scope: 'team' } as never);
		const result = await agent.run('Remember our brand colour is teal.');
		expect(result.finalOutput).toBe('Saved.');
		expect(lastRequest.instructions).toContain('# Memory');
		expect(lastRequest.instructions).toContain('- Payments: Stripe Checkout, test mode.');
		expect(lastRequest.instructions).not.toContain('None.');
		expect(lastRequest.tools?.map(item => item.name)).toEqual(expect.arrayContaining(['memory_save', 'memory_read', 'memory_delete']));
		expect(await listMemories('project:shop')).toEqual(expect.arrayContaining([expect.objectContaining({ subject: 'Brand colours', content: 'Teal.', conversation: result.conversationId })]));
		expect(agent.changes).toBe(1);
	});
});

/** Emits one complete provider SSE response with a single output item. */
function streamed(item: Record<string, unknown>): Response {
	const response = { id: `resp_${String(item.id)}`, object: 'response', created_at: 1, model: 'test-model', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
