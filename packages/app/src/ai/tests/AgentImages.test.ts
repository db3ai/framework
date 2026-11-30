import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { Agent, AiConversation, AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation, agentConversationTimeline, type AgentTool } from '@db3.ai/app/ai';

/** Plain agent; the provider is the mocked fetch below. */
class LookingAgent extends Agent {
	/** Keeps the provider request deterministic. */
	instructions(): string { return 'Describe what you see.'; }
	/** Needs no tools. */
	protected tools(): AgentTool[] { return []; }
}

let database: GeneratedTestDatabase;
let application: App;
let root: string;
const fetch = vi.fn<typeof globalThis.fetch>();

/** A completed Responses stream with one assistant message. */
function reply(text: string): Response {
	const response = { id: 'resp_image', object: 'response', created_at: 1, model: 'test-model', status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } };
	const message = { type: 'message', id: 'msg_image', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const events = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.done', output_index: 0, item: message },
		{ type: 'response.completed', response: { ...response, output: [message] } },
	];
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** The user messages the provider received in one request. */
function userMessages(call: number): Array<{ content: unknown }> {
	return JSON.parse(String(fetch.mock.calls[call]?.[1]?.body)).input.filter((item: { role?: string }) => item.role === 'user');
}

beforeAll(async () => {
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	database = await createGeneratedTestDatabase('agent_images');
	root = await mkdtemp(join(tmpdir(), 'agent-images-'));
	application = new App({ db: database.db, storage: { default: 'local', disks: { local: { driver: 'local', root } } }, ai: { apiKey: 'synthetic-test-key', model: 'test-model', rateLimiter: false, fetch } });
	await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation, MediaLibrary, MediaFile, MediaItem);
});

afterAll(async () => {
	await application?.close();
	await database?.destroy();
	vi.unstubAllEnvs();
	if (root) await rm(root, { recursive: true, force: true });
});

describe('agent images', () => {
	it('sends attached media images to the model, scaled down, and replays them in later turns', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const screenshot = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#cc2222' } }).png().toBuffer();
		const file = await application.media.storeFile({ library, contents: screenshot, name: 'screen.png', mimeType: 'image/png' });

		fetch.mockResolvedValueOnce(reply('A red screen.'));
		const first = await new LookingAgent({ user: 'viewer', scope: 'team' }).input('What is this?', [file.id]).run();
		const [message] = userMessages(0);
		expect(message.content).toEqual([{ type: 'input_text', text: 'What is this?' }, { type: 'input_image', image_url: expect.stringMatching(/^data:image\/webp;base64,/), detail: 'auto' }]);
		const image = Buffer.from(String((message.content as Array<{ image_url?: string }>)[1].image_url).split(',')[1], 'base64');
		expect((await sharp(image).metadata()).width).toBe(1600);

		fetch.mockResolvedValueOnce(reply('Still red.'));
		await new LookingAgent({ user: 'viewer', scope: 'team', conversationId: first.conversationId }).run('And now?');
		const [earlier, latest] = userMessages(1);
		expect(earlier.content).toEqual(message.content);
		expect(latest.content).toBe('And now?');

		const saved = await AiMessage.where('conversation', first.conversationId).orderBy('sequence', 'asc').all();
		expect(agentConversationTimeline(saved).find(item => item.kind === 'message' && item.role === 'user')).toMatchObject({ content: 'What is this?', images: [file.id] });
	});

	it('refuses an image the media library does not hold before calling the model', async () => {
		await expect(new LookingAgent({ user: 'viewer', scope: 'team' }).input('Look', ['01MISSINGMEDIAFILE0000000000']).run()).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('refuses a steering image the model cannot read before the message is accepted', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const drawing = await application.media.storeFile({ library, contents: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), name: 'drawing.svg', mimeType: 'image/svg+xml' });
		await expect(application.ai.conversations.steer({ conversationId: '1', message: 'Like this', images: [drawing.id], idempotencyKey: 'steer-svg' })).rejects.toThrow('drawing.svg is not an image the AI can read.');
	});

	it('keeps a conversation going when an earlier image was deleted', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const file = await application.media.storeFile({ library, contents: await sharp({ create: { width: 40, height: 40, channels: 3, background: '#22cc22' } }).png().toBuffer(), name: 'green.png', mimeType: 'image/png' });
		fetch.mockResolvedValueOnce(reply('Green.'));
		const first = await new LookingAgent({ user: 'viewer', scope: 'team' }).input('Colour?', [file.id]).run();
		await application.media.deleteFile(file.id);

		fetch.mockResolvedValueOnce(reply('It was green.'));
		await new LookingAgent({ user: 'viewer', scope: 'team', conversationId: first.conversationId }).run('What was it?');
		const [earlier] = userMessages(fetch.mock.calls.length - 1);
		expect(earlier.content).toEqual([{ type: 'input_text', text: 'Colour?' }, { type: 'input_text', text: '(An attached image, ' + file.id + ', can no longer be shown.)' }]);
	});
});
