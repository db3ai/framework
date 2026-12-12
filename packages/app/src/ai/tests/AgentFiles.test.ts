import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { MediaFile, MediaItem, MediaLibrary, MEDIA_UPLOAD_TYPES } from '@db3.ai/app/media';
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
	database = await createGeneratedTestDatabase('agent_files');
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

describe('agent files', () => {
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
		expect(agentConversationTimeline(saved).find(item => item.kind === 'message' && item.role === 'user')).toMatchObject({ content: 'What is this?', files: [file.id] });
	});

	it('refuses an image the media library does not hold before calling the model', async () => {
		await expect(new LookingAgent({ user: 'viewer', scope: 'team' }).input('Look', ['01MISSINGMEDIAFILE0000000000']).run()).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('refuses a steering image the model cannot read before the message is accepted', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const drawing = await application.media.storeFile({ library, contents: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), name: 'drawing.svg', mimeType: 'image/svg+xml' });
		await expect(application.ai.conversations.steer({ conversationId: '1', message: 'Like this', files: [drawing.id], idempotencyKey: 'steer-svg' })).rejects.toThrow('drawing.svg is not a file the AI can read.');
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
		expect(earlier.content).toEqual([{ type: 'input_text', text: 'Colour?' }, { type: 'input_text', text: '(An attached file, ' + file.id + ', can no longer be shown.)' }]);
	});

	it('uploads an attached document once, streamed, and sends it by file id to OpenAI only', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const sheet = await application.media.storeFile({ library, contents: 'name,total\nAda,3\n', name: 'totals.csv', mimeType: 'text/csv' });
		const uploads: string[] = [];
		const before = fetch.mock.calls.length;
		fetch.mockImplementation(async (url, init) => {
			if (String(url).endsWith('/files')) {
				let body = '';
				for await (const chunk of init!.body as ReadableStream<Uint8Array>) body += Buffer.from(chunk).toString();
				uploads.push(body);
				return new Response(JSON.stringify({ id: 'file-synthetic', object: 'file', bytes: 18, created_at: 1, filename: 'totals.csv', purpose: 'user_data' }), { headers: { 'content-type': 'application/json' } });
			}
			return reply('Ada has 3.');
		});
		let calls: typeof fetch.mock.calls;
		try {
			const first = await new LookingAgent({ user: 'viewer', scope: 'team' }).input('Who has what?', [sheet.id]).run();
			await new LookingAgent({ user: 'viewer', scope: 'team', conversationId: first.conversationId }).run('Sure?');
		} finally { calls = fetch.mock.calls.slice(before); fetch.mockReset(); }
		expect(uploads).toHaveLength(1);
		expect(uploads[0]).toContain('name="purpose"\r\n\r\nuser_data');
		expect(uploads[0]).toContain('filename="totals.csv"\r\nContent-Type: text/csv\r\n\r\nname,total\nAda,3\n');
		const responseCalls = calls.filter(([url]) => String(url).endsWith('/responses'));
		expect(responseCalls).toHaveLength(2);
		const [message] = JSON.parse(String(responseCalls[0]![1]!.body)).input.filter((item: { role?: string }) => item.role === 'user');
		expect(message.content).toEqual([
			{ type: 'input_text', text: 'Who has what?' },
			{ type: 'input_text', text: `Attached file totals.csv (id ${sheet.id}). Call read_attached_rows with this id to read any of its rows.` },
			{ type: 'input_file', file_id: 'file-synthetic' },
		]);
		expect(((await MediaFile.find(sheet.id))!.meta as Record<string, Record<string, string>>).aiFiles).toEqual({ [application.ai.fileAccount()]: 'file-synthetic' });
	});

	it('lets the model read further rows of an attached spreadsheet, and no other file', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const sheet = await application.media.storeFile({ library, contents: 'name,total\n' + Array.from({ length: 500 }, (_, index) => `Row ${index + 1},${index}`).join('\n'), name: 'long.csv', mimeType: 'text/csv', meta: { aiFiles: { [application.ai.fileAccount()]: 'file-known' } } });
		const other = await application.media.storeFile({ library, contents: 'secret,1', name: 'other.csv', mimeType: 'text/csv' });
		const calls = [
			{ type: 'function_call', id: 'fc_rows', call_id: 'call_rows', name: 'read_attached_rows', arguments: JSON.stringify({ file: sheet.id, sheet: null, from: 400, count: 2 }) },
			{ type: 'function_call', id: 'fc_other', call_id: 'call_other', name: 'read_attached_rows', arguments: JSON.stringify({ file: other.id, sheet: null, from: 1, count: 2 }) },
		];
		const response = { id: 'resp_rows', object: 'response', model: 'test-model', created_at: 1, status: 'completed', output: calls, usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } };
		const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }, ...calls.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })), { type: 'response.completed', response }];
		const before = fetch.mock.calls.length;
		fetch.mockResolvedValueOnce(new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })).mockResolvedValueOnce(reply('Row 399 has 398.'));
		await new LookingAgent({ user: 'viewer', scope: 'team' }).input('What is in row 400?', [sheet.id]).run();
		const outputs = JSON.parse(String(fetch.mock.calls[before + 1]![1]!.body)).input.filter((item: { type?: string }) => item.type === 'function_call_output');
		expect(JSON.parse(outputs[0].output.text ?? outputs[0].output)).toEqual({ file: 'long.csv', rows: [[400, 'Row 399', '398'], [401, 'Row 400', '399']], more: true });
		expect(JSON.parse(outputs[1].output.text ?? outputs[1].output)).toEqual({ error: 'No file with that id is attached to this conversation.' });
	});

	it('shows the pictures inside an attached Word document after it, saying where each sat', async () => {
		const library = await application.media.libraryFor({ scopeType: 'test.agent', scopeId: 'team' });
		const contents = await readFile(new URL('../../media/tests/fixtures/pictures.docx', import.meta.url));
		const document = await application.media.storeFile({ library, contents, name: 'Quote.docx', mimeType: MEDIA_UPLOAD_TYPES.docx.mimeType, meta: { aiFiles: { [application.ai.fileAccount()]: 'file-word' } } });
		const before = fetch.mock.calls.length;
		fetch.mockResolvedValueOnce(reply('A red kitchen and a blue plan.'));
		await new LookingAgent({ user: 'viewer', scope: 'team' }).input('What is in this quote?', [document.id]).run();
		const [message] = userMessages(before);
		const [first, second] = (await application.media.documentImages(document)).images;
		expect(message.content).toEqual([
			{ type: 'input_text', text: 'What is in this quote?' },
			{ type: 'input_text', text: `Attached file Quote.docx (id ${document.id}).` },
			{ type: 'input_file', file_id: 'file-word' },
			{ type: 'input_text', text: `Picture 1 of 2 in Quote.docx (id ${first!.file.id}), described as "Old kitchen", after "…Kitchen refit quote The current kitchen & dining room:" and before "Proposed layout below. A chart: Thanks, Ada…":` },
			{ type: 'input_image', image_url: expect.stringMatching(/^data:image\/webp;base64,/), detail: 'auto' },
			{ type: 'input_text', text: `Picture 2 of 2 in Quote.docx (id ${second!.file.id}), after "…Kitchen refit quote The current kitchen & dining room: Proposed layout below." and before "A chart: Thanks, Ada…":` },
			{ type: 'input_image', image_url: expect.stringMatching(/^data:image\/webp;base64,/), detail: 'auto' },
			{ type: 'input_text', text: 'Quote.docx also has pictures not shown to you: image3.emf (a type the AI cannot read).' },
		]);
	});
});
