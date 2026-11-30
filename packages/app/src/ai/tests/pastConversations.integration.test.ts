import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Agent, AiConversation, AiMessage, AiRateLimitBucket, AiRequest, listConversations, type AgentTool, type AiConversation as Conversation } from '@db3.ai/app/ai';

/** Instructions and tools of the last request the provider received. */
let lastRequest: { instructions?: string; tools?: { name?: string }[] } = {};

/** An agent shared by a team whose conversations are about one project. */
class ProjectAgent extends Agent {
	protected override readonly pastConversations = 5;
	summarized: Conversation[] = [];
	/** Plain instructions so the past-conversations section is easy to find. */
	instructions(): string { return 'Help with the project.'; }
	/** No own tools; the framework adds the conversation tools. */
	protected tools(): AgentTool[] { return []; }
	/** Conversations about another project are a different family. */
	protected override conversationMetadata(): Record<string, string | null> { return { project: (this.context as { project?: string }).project ?? null }; }
	/** Records summaries the way an app would tell its open lists. */
	protected override async onConversationSummarized(conversation: Conversation): Promise<void> { this.summarized.push(conversation); }
}

describe('past conversations', () => {
	let database: GeneratedTestDatabase;
	let application: App;
	const fetch = vi.fn<typeof globalThis.fetch>();

	beforeAll(async () => {
		vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
		database = await createGeneratedTestDatabase('past_conversations');
		application = new App({ db: database.db, ai: { apiKey: 'synthetic-test-key', model: 'test-model', rateLimiter: false, fetch, streaming: { enabled: true, authorize: (context, conversation) => context.userId === 'member' && conversation.agent === 'ProjectAgent' } } });
		await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage);
	});
	beforeEach(async () => {
		fetch.mockReset();
		fetch.mockImplementation(async (_url, init) => {
			const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean; instructions?: string; tools?: { name?: string }[] };
			if (!body.stream) return Response.json({ model: 'test-model', output_text: JSON.stringify({ title: 'Teal brand colours', summary: 'The user asked for teal buttons. They were changed.', icon: '🎨 extra' }), usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } });
			lastRequest = body;
			return completedProviderResponse('Done');
		});
		for (const Model of [AiMessage, AiRequest, AiConversation]) await Model.query().delete();
	});
	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); vi.unstubAllEnvs(); }
	});

	it('summarizes each finished turn with a title and one icon, and tells the agent', async () => {
		const agent = new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never);
		const result = await agent.run('Please make every button on the shop teal like our brand');
		const conversation = await AiConversation.findOrFail(result.conversationId);
		expect(conversation).toMatchObject({ title: 'Teal brand colours', summary: 'The user asked for teal buttons. They were changed.', icon: '🎨' });
		expect(agent.summarized.map(row => row.id)).toEqual([result.conversationId]);
	});

	it('lists earlier conversations of the same project in the instructions and leaves others out', async () => {
		const first = await new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never).run('Make the buttons teal');
		await new ProjectAgent({ user: null, scope: 'team', project: 'blog' } as never).run('Write about cats');
		await new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never).run('Now add a footer');
		expect(lastRequest.instructions).toContain('# Earlier conversations');
		expect(lastRequest.instructions).toContain(`(id ${first.conversationId}): The user asked for teal buttons.`);
		expect(lastRequest.instructions?.match(/\(id /g)).toHaveLength(1);
		expect(lastRequest.tools?.map(item => item.name)).toEqual(expect.arrayContaining(['conversations_search', 'conversation_read']));
	});

	it('lists, searches and authorizes conversations for a reader', async () => {
		const shop = await new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never).run('Make the buttons teal');
		await AiConversation.where('id', shop.conversationId).patch({ summary: 'Changed the checkout page.' });
		await new ProjectAgent({ user: null, scope: 'team', project: 'blog' } as never).run('Write about cats');
		const family = { scope: 'team', user: null, agents: ['ProjectAgent'], metadata: { project: 'shop' } };
		expect((await application.ai.conversations.list({ userId: 'member', scopeId: 'team' }, family)).map(item => item.id)).toEqual([shop.conversationId]);
		expect(await application.ai.conversations.list({ userId: 'member', scopeId: 'team' }, family, { search: 'checkout' })).toHaveLength(1);
		expect(await application.ai.conversations.list({ userId: 'member', scopeId: 'team' }, family, { search: 'invoices' })).toHaveLength(0);
		expect(await application.ai.conversations.list({ userId: 'stranger', scopeId: 'team' }, family)).toHaveLength(0);
		expect(await application.ai.conversations.list({ userId: 'member', scopeId: 'other' }, family)).toHaveLength(0);
	});

	it('pages through conversations updated in the same second', async () => {
		const ids: string[] = [];
		for (const text of ['One', 'Two', 'Three']) ids.push((await new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never).run(text)).conversationId);
		await AiConversation.query().whereIn('id', ids).patch({ updatedAt: new Date('2026-11-30T12:00:00Z') });
		const family = { scope: 'team', user: null, agents: ['ProjectAgent'] };
		const seen: string[] = [];
		let before: string | undefined;
		for (let page = 0; page < 4; page++) {
			const [item] = await listConversations(family, { limit: 1, before });
			if (!item) break;
			seen.push(item.id);
			before = item.cursor;
		}
		expect(seen.sort()).toEqual([...ids].sort());
	});

	it('keeps a turn finished when the summary fails', async () => {
		fetch.mockImplementation(async (_url, init) => JSON.parse(String(init?.body ?? '{}')).stream ? completedProviderResponse('Done') : new Response('nope', { status: 400 }));
		const result = await new ProjectAgent({ user: null, scope: 'team', project: 'shop' } as never).run('Make the buttons teal');
		expect(result.finalOutput).toBe('Done');
		expect(await AiConversation.findOrFail(result.conversationId)).toMatchObject({ title: 'Make the buttons teal', summary: null, icon: null });
	});
});

/** Emits a complete provider SSE response. */
function completedProviderResponse(text: string): Response {
	const item = { type: 'message', id: 'msg_past', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const response = { id: 'resp_past', object: 'response', created_at: 1, model: 'test-model', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
		{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
