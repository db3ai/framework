import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { App } from '@db3.ai/app/server';
import { Agent, AiConversation, builtInSkills, type AgentSkill, AiMessage, AiRateLimitBucket, AiRateLimitReservation, AiRequest, CODING_AGENT_INSTRUCTIONS, LocalCodingWorkspace, codingTools, readImageThroughShell, workspacePath, type AgentTool, type BaseAgentContext } from '@db3.ai/app/ai';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';

let database: GeneratedTestDatabase;
let application: App;
let root: string;
const fetch = vi.fn<typeof globalThis.fetch>();

let responses = 0;
/** Supplies deterministic Responses API SSE while exercising the real SDK and framework. */
function streamResponse(output: unknown[], text = ''): Response {
	const response = { id: `resp_${++responses}`, object: 'response', created_at: 1, model: 'test-model', status: 'completed', output, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
	const events: Record<string, unknown>[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }];
	for (const [index, item] of output.entries()) {
		events.push({ type: 'response.output_item.added', output_index: index, item });
		if (text) events.push({ type: 'response.output_text.delta', item_id: 'msg_test', output_index: index, content_index: 0, delta: text });
		events.push({ type: 'response.output_item.done', output_index: index, item });
	}
	events.push({ type: 'response.completed', response });
	return new Response(events.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** Completes a model turn with a final assistant message. */
function textStream(text: string): Response {
	return streamResponse([{ type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], text);
}

/** Reads the provider input sent on one recorded request. */
function requestInput(index: number): Record<string, unknown>[] {
	return JSON.parse(String(fetch.mock.calls[index]?.[1]?.body)).input;
}

/** Minimal application coding agent working in a temporary folder. */
class FolderCodingAgent extends Agent<BaseAgentContext & { root: string; checkInMs?: number }> {
	protected override readonly maxTurns = null;
	/** Uses the shared coding instructions unchanged. */
	protected instructions(): string { return CODING_AGENT_INSTRUCTIONS; }
	/** Gives the model the native coding tools over a local folder. */
	protected tools(): AgentTool[] { return codingTools(new LocalCodingWorkspace(this.context.root), { signal: () => this.runSignal, checkInMs: this.context.checkInMs }); }
}

/** An agent with no shell that reads the built-in skills through skill_open. */
class SkilledAgent extends Agent<BaseAgentContext> {
	protected override readonly maxTurns = null;
	protected instructions(): string { return 'Help with design.'; }
	protected tools(): AgentTool[] { return []; }
	protected override async skills(): Promise<AgentSkill[]> { return builtInSkills(); }
}

beforeAll(async () => {
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	database = await createGeneratedTestDatabase('ai_coding');
	application = new App({ db: database.db, ai: { apiKey: 'synthetic-test-key', model: 'test-model', fetch, rateLimiter: false } });
	await application.db.install(AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation);
});

beforeEach(async () => {
	fetch.mockReset();
	root = await mkdtemp(join(tmpdir(), 'db3-coding-'));
	await AiMessage.query().delete();
	await AiRequest.query().delete();
	await AiConversation.query().delete();
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

afterAll(async () => {
	try { await application?.close(); } finally {
		await database?.destroy();
		vi.unstubAllEnvs();
	}
});

describe('Coding tools', () => {
	it('edits files and runs commands through native shell and apply_patch calls, then replays them as native items', async () => {
		await writeFile(join(root, 'greeting.txt'), 'hello\n');
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'apply_patch_call', id: 'apc_1', call_id: 'call_patch', status: 'completed', operation: { type: 'update_file', path: 'greeting.txt', diff: '@@\n-hello\n+hello world\n' } }]))
			.mockResolvedValueOnce(streamResponse([{ type: 'shell_call', id: 'sh_1', call_id: 'call_shell', status: 'completed', action: { commands: ['cat greeting.txt', 'exit 3'], timeout_ms: 5_000 } }]))
			.mockResolvedValueOnce(textStream('Updated the greeting.'));

		const result = await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root }).run('Change the greeting.');

		expect(result.finalOutput).toBe('Updated the greeting.');
		expect(await readFile(join(root, 'greeting.txt'), 'utf8')).toBe('hello world\n');
		const first = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
		expect(first.tools.map((tool: { type: string; name?: string }) => tool.type === 'function' ? tool.name : tool.type)).toEqual(['shell', 'running_command', 'apply_patch', 'update_plan', 'view_image']);
		expect(requestInput(1)).toContainEqual(expect.objectContaining({ type: 'apply_patch_call_output', call_id: 'call_patch', status: 'completed' }));
		const shellOutput = requestInput(2).find(item => item.type === 'shell_call_output') as { output: { stdout: string; outcome: { exit_code?: number } }[] };
		expect(shellOutput.output.map(entry => [entry.stdout, entry.outcome.exit_code])).toEqual([['hello world\n', 0], ['', 3]]);

		const tools = await AiMessage.query().where('role', 'tool').where('toolState', 'success').orderBy('sequence').all();
		expect(tools.map(message => [message.toolName, (message.contentJson as { arguments: unknown }).arguments])).toEqual([
			['apply_patch', { type: 'update_file', path: 'greeting.txt', diff: '@@\n-hello\n+hello world\n' }],
			['shell', { commands: ['cat greeting.txt', 'exit 3'], timeoutMs: 5_000 }],
		]);

		fetch.mockResolvedValueOnce(textStream('Still updated.'));
		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root, conversationId: result.conversationId }).run('Is it done?');
		const replay = requestInput(3);
		expect(replay).toContainEqual(expect.objectContaining({ type: 'apply_patch_call', call_id: 'call_patch', operation: expect.objectContaining({ path: 'greeting.txt' }) }));
		expect(replay).toContainEqual(expect.objectContaining({ type: 'shell_call', call_id: 'call_shell' }));
		expect(replay).toContainEqual(expect.objectContaining({ type: 'shell_call_output', call_id: 'call_shell' }));
		expect(replay.some(item => item.type === 'function_call')).toBe(false);
	});

	it('reports a patch that does not apply back to the model without changing the file', async () => {
		await writeFile(join(root, 'greeting.txt'), 'hello\n');
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'apply_patch_call', id: 'apc_2', call_id: 'call_bad', status: 'completed', operation: { type: 'update_file', path: '../outside.txt', diff: '@@\n-x\n+y\n' } }]))
			.mockResolvedValueOnce(textStream('That path is outside the workspace.'));

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root }).run('Edit outside.');

		const output = requestInput(1).find(item => item.type === 'apply_patch_call_output') as { status: string; output: string };
		expect(output).toMatchObject({ status: 'failed' });
		expect(output.output).toContain('relative path inside the workspace');
	});

	it('shows a screenshot to the model in that turn and keeps only its description', async () => {
		await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#3366cc' } }).png().toFile(join(root, 'shot.png'));
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: 'fc_1', call_id: 'call_view', name: 'view_image', arguments: JSON.stringify({ path: 'shot.png' }), status: 'completed' }]))
			.mockResolvedValueOnce(textStream('It is a blue rectangle.'))
			.mockResolvedValueOnce(textStream('Still blue.'));

		const first = await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root }).run('Look at shot.png.');

		const output = requestInput(1).find(item => item.type === 'function_call_output') as { output: { type: string; image_url?: string; text?: string }[] };
		const image = output.output.find(part => part.type === 'input_image');
		expect(image?.image_url).toMatch(/^data:image\/webp;base64,/);
		const picture = await sharp(Buffer.from(image!.image_url!.split(',')[1]!, 'base64')).metadata();
		expect([picture.width, picture.height]).toEqual([2048, 1024]);

		const saved = await AiMessage.query().where({ toolName: 'view_image' }).first();
		expect(JSON.stringify(saved)).not.toContain('base64');
		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root, conversationId: first.conversationId }).run('And now?');
		const replayed = JSON.stringify(requestInput(2));
		expect(replayed).toContain('shot.png');
		expect(replayed).toContain('\\"width\\":2048');
		expect(replayed).not.toContain('base64');
	});

	it('tells the model when an image is missing', async () => {
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: 'fc_2', call_id: 'call_missing', name: 'view_image', arguments: JSON.stringify({ path: 'nope.png' }), status: 'completed' }]))
			.mockResolvedValueOnce(textStream('No screenshot yet.'));

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root }).run('Look.');

		const output = requestInput(1).find(item => item.type === 'function_call_output') as { output: string };
		expect(output.output).toContain('nope.png does not exist');
	});
});

describe('Shell output limit', () => {
	it('cuts output at its own limit but repeats the call\'s max_output_length, which the Responses API requires to match', async () => {
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'shell_call', id: 'sh_big', call_id: 'call_big', status: 'completed', action: { commands: ['printf "x%.0s" $(seq 1 300)'], max_output_length: 21_000 } }]))
			.mockResolvedValueOnce(streamResponse([{ type: 'shell_call', id: 'sh_plain', call_id: 'call_plain', status: 'completed', action: { commands: ['echo plain'] } }]))
			.mockResolvedValueOnce(textStream('Done.'));
		class SmallOutputAgent extends FolderCodingAgent {
			protected override tools(): AgentTool[] { return codingTools(new LocalCodingWorkspace(this.context.root), { maxOutputLength: 100 }); }
		}

		await new SmallOutputAgent({ user: 'ada', scope: 'team-a', root }).run('Print a lot.');

		const big = requestInput(1).find(item => item.type === 'shell_call_output') as { max_output_length?: number; output: { stdout: string }[] };
		expect(big.max_output_length).toBe(21_000);
		expect(big.output[0]!.stdout.length).toBeLessThan(300);
		const plain = requestInput(2).filter(item => item.type === 'shell_call_output').at(-1)!;
		expect(plain).not.toHaveProperty('max_output_length');
	});
});

describe('Long commands', () => {
	/** A model turn that calls one tool. */
	const shellCall = (id: string, command: string) => streamResponse([{ type: 'shell_call', id: `sh_${id}`, call_id: id, status: 'completed', action: { commands: [command, 'echo after'] } }]);
	const commandCall = (id: string, args: Record<string, unknown>) => streamResponse([{ type: 'function_call', id: `fc_${id}`, call_id: id, name: 'running_command', arguments: JSON.stringify({ seconds: null, ...args }), status: 'completed' }]);

	it('hands a still-running command back with its output so far, then waits for it to end', async () => {
		fetch
			.mockResolvedValueOnce(shellCall('call_long', 'echo started; sleep 1.5; echo finished'))
			.mockResolvedValueOnce(commandCall('call_wait', { id: 1, action: 'wait', seconds: 30 }))
			.mockResolvedValueOnce(textStream('The tests finished.'));
		const events: { type: string; progress?: { data?: { output?: string } } }[] = [];

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root, checkInMs: 500 }).stream('Run the tests.', async event => { events.push(event as never); });

		const checkIn = (requestInput(1).find(item => item.type === 'shell_call_output') as { output: { stdout: string; stderr: string; outcome: { type: string } }[] }).output;
		expect(checkIn).toHaveLength(1);
		expect(checkIn[0]!.stdout).toBe('started\n');
		expect(checkIn[0]!.stderr).toContain('Command 1 is still running');
		expect(checkIn[0]!.stderr).toContain('The 1 command(s) after it in this call did not run.');
		const waited = requestInput(2).find(item => item.type === 'function_call_output') as { output: string };
		expect(waited.output).toMatch(/^Command 1 exited with code 0 after \d+ s\./);
		expect(waited.output).toContain('finished');
		expect(waited.output).not.toContain('started');
		expect(events.some(event => event.type === 'tool.progress' && event.progress?.data?.output?.includes('started'))).toBe(true);
	});

	it('stops a command the model decides is not worth waiting for', async () => {
		fetch
			.mockResolvedValueOnce(shellCall('call_slow', `echo working; sleep 30; touch ${join(root, 'never')}`))
			.mockResolvedValueOnce(commandCall('call_stop', { id: 1, action: 'stop' }))
			.mockResolvedValueOnce(textStream('Stopped the slow suite.'));

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root, checkInMs: 300 }).run('Run the tests.');

		const stopped = requestInput(2).find(item => item.type === 'function_call_output') as { output: string };
		expect(stopped.output).toMatch(/^Stopped command 1 after \d+ s\./);
		await expect(readFile(join(root, 'never'))).rejects.toThrow();
	});

	it('stops commands still running when the turn ends', async () => {
		fetch
			.mockResolvedValueOnce(shellCall('call_left', `sleep 1; touch ${join(root, 'late')}`))
			.mockResolvedValueOnce(textStream('Done.'));

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root, checkInMs: 200 }).run('Start it.');
		await new Promise(resolve => setTimeout(resolve, 1_500));

		await expect(readFile(join(root, 'late'))).rejects.toThrow();
	});

	it('starts no command once the run is stopped', async () => {
		const stopped = new AbortController();
		stopped.abort();
		const [shell] = codingTools(new LocalCodingWorkspace(root), { signal: () => stopped.signal });
		await expect((shell as unknown as { shell: { run(action: unknown): Promise<unknown> } }).shell.run({ commands: [`touch ${join(root, 'ran')}`] })).rejects.toThrow();
		await expect(readFile(join(root, 'ran'))).rejects.toThrow();
	});

	it('says when a command is no longer running', async () => {
		fetch
			.mockResolvedValueOnce(commandCall('call_gone', { id: 7, action: 'wait' }))
			.mockResolvedValueOnce(textStream('Nothing to wait for.'));

		await new FolderCodingAgent({ user: 'ada', scope: 'team-a', root }).run('Wait.');

		expect((requestInput(1).find(item => item.type === 'function_call_output') as { output: string }).output).toContain('There is no running command 7');
	});
});

describe('Workspace paths', () => {
	it.each(['/etc/passwd', '../up.txt', 'a/../../b', 'C:/x', 'a//b', ''])('rejects %s', value => {
		expect(() => workspacePath(value)).toThrow('relative path inside the workspace');
	});

	it('normalizes ordinary relative paths', () => {
		expect(workspacePath('./src/app.ts')).toBe('src/app.ts');
		expect(workspacePath('src\\app.ts')).toBe('src/app.ts');
	});
});

describe('Local coding workspace', () => {
	it('reads an image through its shell, outside the folder and with quotes in the name, and refuses one too large', async () => {
		const workspace = new LocalCodingWorkspace(root);
		const outside = await mkdtemp(join(tmpdir(), 'db3-image-'));
		try {
			const png = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#fff' } }).png().toBuffer();
			await writeFile(join(outside, "it's.png"), png);
			expect(Buffer.from((await workspace.readImage(join(outside, "it's.png"), 20_000_000))!)).toEqual(png);
			expect(await workspace.readImage('missing.png', 20_000_000)).toBeNull();
			await expect(readImageThroughShell(workspace, join(outside, "it's.png"), 10)).rejects.toThrow('viewport-sized screenshot');
		} finally { await rm(outside, { recursive: true, force: true }); }
	});

	it('stops a command at its time limit and reports a timeout', async () => {
		const workspace = new LocalCodingWorkspace(root);
		const [tool] = codingTools(workspace, { defaultTimeoutMs: 1_000 });
		const result = await (tool as unknown as { shell: { run(action: unknown): Promise<{ output: { outcome: { type: string } }[] }> } }).shell.run({ commands: ['sleep 5', 'echo never'] });
		await tool!.close?.();
		expect(result.output.map(entry => entry.outcome.type)).toEqual(['timeout']);
	});

	it('streams output while the command runs, keeping a character split across chunks whole', async () => {
		const chunks: string[] = [];
		const result = await new LocalCodingWorkspace(root).run(`printf 'one\\n'; sleep 0.2; printf '\\303'; sleep 0.2; printf '\\251'; sleep 0.2; printf 'two\\n' >&2`, { timeoutMs: 5_000, onOutput: chunk => chunks.push(`${chunk.stream}:${chunk.text}`) });
		expect(chunks).toEqual(['stdout:one\n', 'stdout:é', 'stderr:two\n']);
		expect(result).toMatchObject({ stdout: 'one\né', stderr: 'two\n', exitCode: 0 });
	});
});

describe('Agent skills', () => {
	it('lists skills in the instructions and lets an agent without a shell open one', async () => {
		fetch
			.mockResolvedValueOnce(streamResponse([{ type: 'function_call', id: 'fc_skill', call_id: 'call_skill', name: 'skill_open', arguments: JSON.stringify({ name: 'forms', file: null }) }]))
			.mockResolvedValueOnce(textStream('Labels go above fields.'));

		await new SkilledAgent({ user: 'ada', scope: 'team-a' }).run('Where do labels go?');

		const first = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
		expect(first.instructions).toContain('# Skills');
		expect(first.instructions).toMatch(/- forms: Designing forms/);
		expect(first.tools.map((tool: { name?: string }) => tool.name)).toContain('skill_open');
		const output = requestInput(1).find(item => item.type === 'function_call_output') as { output: string };
		expect(output.output).toContain('visible `<label>`');
	});
});
