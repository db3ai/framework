import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunContext, type FunctionTool } from '@openai/agents';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Agent, AiConversation, AiMessage, AiRateLimitBucket, AiRequest, fileViewKind, type AgentTool, type AgentViewKind } from '@db3.ai/app/ai';
import { MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { parseViewLink } from '@db3.ai/app/views';

/** The last request the provider received. */
let lastRequest: { instructions?: string; tools?: { name?: string }[] } = {};

/** Files the agent changed, as an app would hear about them. */
const changes: { path: string; deleted: boolean }[] = [];

/** The shop project's files. */
const files = fileViewKind({
	library: () => app().media.libraryFor({ scopeType: 'test.project', scopeId: 'shop' }),
	changed: async item => { changes.push({ path: item.path, deleted: item.deleted }); },
});

/** An agent that shows its work as files. */
class PlanningAgent extends Agent {
	instructions(): string { return 'Plan the shop.'; }
	protected tools(): AgentTool[] { return []; }
	protected override views(): AgentViewKind[] { return [files]; }
}

let application: App;
/** The running app, as framework code reaches it. */
function app(): App { return application; }

/** Calls one of the file tools directly. */
async function call(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
	const found = files.tools!().find(item => item.name === name) as unknown as FunctionTool;
	const output = await found.invoke(new RunContext({}), JSON.stringify(input));
	return (typeof output === 'string' ? JSON.parse(output) : output) as Record<string, unknown>;
}

describe('file view kind', () => {
	let database: GeneratedTestDatabase;
	let root: string;
	const fetch = vi.fn<typeof globalThis.fetch>();

	beforeAll(async () => {
		vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
		database = await createGeneratedTestDatabase('file_view_kind');
		root = await mkdtemp(join(tmpdir(), 'file-view-kind-'));
		application = new App({ db: database.db, storage: { default: 'local', disks: { local: { driver: 'local', root } } }, ai: { apiKey: 'synthetic-test-key', model: 'test-model', rateLimiter: false, fetch } });
		await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage, MediaLibrary, MediaFile, MediaItem);
	});
	beforeEach(async () => {
		fetch.mockReset();
		changes.length = 0;
		for (const Model of [AiMessage, AiRequest, AiConversation, MediaItem, MediaFile]) await Model.query().delete();
	});
	afterAll(async () => {
		try { await application?.close(); } finally { await database?.destroy(); await rm(root, { recursive: true, force: true }); vi.unstubAllEnvs(); }
	});

	it('tells the agent how to link files and lets it write one', async () => {
		let call = 0;
		fetch.mockImplementation(async (_url, init) => {
			lastRequest = JSON.parse(String(init?.body ?? '{}'));
			call++;
			return call === 1
				? streamed({ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'file_write', arguments: JSON.stringify({ path: 'plan.md', content: '# Plan' }), status: 'completed' })
				: streamed({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Here is the plan.', annotations: [] }] });
		});
		await new PlanningAgent({ user: 'member', scope: 'team' } as never).run('Write a plan.');
		expect(lastRequest.instructions).toContain('# Showing things');
		expect(lastRequest.instructions).toContain('[label](view:<kind>/<id>)');
		expect(lastRequest.tools?.map(item => item.name)).toEqual(expect.arrayContaining(['file_write', 'file_read', 'file_list', 'file_delete']));
		const item = await MediaItem.where({ path: '/plan.md' }).first();
		expect(item).not.toBeNull();
		const conversation = await AiConversation.query().first();
		const written = await MediaFile.find(item!.file!.stringIdOrFail());
		expect(written!.meta).toMatchObject({ conversation: conversation!.id, run: expect.any(String) });
		expect((await AiRequest.find(String(written!.meta!.run)))!.conversation?.id).toBe(conversation!.id);
		expect(changes).toEqual([{ path: '/plan.md', deleted: false }]);
	});

	it('keeps versions under one link, reads them back and deletes them all', async () => {
		const first = await call('file_write', { path: 'prototypes/booking.html', content: '<h1>One</h1>' });
		const second = await call('file_write', { path: '/prototypes/booking.html', content: '<h1>Two</h1>' });
		expect(first.created).toBe(true);
		expect(second.created).toBe(false);
		expect(second.link).toBe(first.link);
		const ref = parseViewLink(String(first.link))!;
		expect(ref.kind).toBe('file');
		expect(await call('file_read', { file: ref.id, version: null })).toMatchObject({ path: '/prototypes/booking.html', type: 'text/html', text: '<h1>Two</h1>', truncated: false });
		expect(await call('file_read', { file: 'prototypes/booking.html', version: first.version })).toMatchObject({ text: '<h1>One</h1>' });
		expect((await call('file_list', {})).files).toEqual([expect.objectContaining({ path: '/prototypes/booking.html', link: first.link, type: 'text/html' })]);
		expect(await call('file_delete', { file: ref.id })).toEqual({ deleted: '/prototypes/booking.html' });
		expect(await MediaFile.query().count()).toBe(0);
		expect(changes.at(-1)).toEqual({ path: '/prototypes/booking.html', deleted: true });
	});

	it('reads characters that span the storage stream\'s chunks whole', async () => {
		// Storage streams 64 KiB at a time, so the 3-byte euro sign lands across the first boundary.
		const content = `${'a'.repeat(65_535)}€ and € again`;
		await call('file_write', { path: 'notes/prices.md', content });
		expect((await call('file_read', { file: 'notes/prices.md', version: null })).text).toBe(content);
	});

	it('refuses paths outside the files and kinds it cannot show', async () => {
		for (const path of ['../secret.md', 'notes.exe', 'folder/']) expect(await call('file_write', { path, content: 'x' })).toHaveProperty('error');
		expect(await call('file_read', { file: 'missing.md', version: null })).toHaveProperty('error');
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
