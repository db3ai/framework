import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { withNotesBilling as withNotesDatabase } from './notes-billing-fixture.mjs';
import { verifyCompatibilityCase } from './notes-process-fixture.mjs';

const [go, rust, ...extra] = process.argv.slice(2);
assert.ok(go && rust && !extra.length, 'Pass the Go and Rust checkouts.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-coding-editor-v1.json', import.meta.url), 'utf8'));
assert.equal(fixture.version, 1);
const invoke = promisify(execFile);
const key = 'notes-editor-fixture-only';
const servers = [];
let current;

/** Expands the one absolute path case to this edition's authorized fixture directory. */
function toolArguments(step, state) {
	if (step.name !== 'view_image') return step.arguments;
	return { path: step.arguments.path.replace('$WORKSPACE', state.workspace) };
}

/** Confirms earlier workspace calls retained their identities, arguments and outcomes. */
async function assertReplay(input, calls, turn, state) {
	for (const step of calls) {
		const name = step.action ? 'shell_call' : step.operation ? 'apply_patch_call' : 'function_call';
		const call = input.find(item => item.type === name && item.call_id === step.id);
		const result = input.find(item => item.type === name + '_output' && item.call_id === step.id);
		if (step.action) {
			assert.deepEqual(call?.action, step.action, 'Native command action changed for ' + step.id);
			assert.deepEqual(result?.output, step.outputs, 'Native command result changed for ' + step.id);
			assert.equal(result.max_output_length, step.action.max_output_length);
		} else if (step.operation) {
			assert.deepEqual(call?.operation, step.operation, 'Native operation changed for ' + step.id);
			assert.equal(result?.status, step.status, 'Native result changed for ' + step.id);
			assert.ok(result.output, 'The result should describe the outcome.');
			if (step.reason) assert.match(result.output, new RegExp(step.reason, 'i'));
		} else {
			assert.equal(call?.name, step.name ?? 'update_plan');
			assert.deepEqual(JSON.parse(call.arguments), toolArguments(step, state));
			if (step.name === 'view_image') {
				await assertImageResult(result?.output, step, turn, state);
			} else {
				assert.equal(result?.output, 'Plan updated');
			}
		}
	}
	for (const item of input.filter(item => item.type === 'function_call' || item.type === 'function_call_output')) {
		assert.ok(calls.some(step => step.arguments && step.id === item.call_id), 'Unexpected function ' + item.call_id);
	}
}

/** Verifies actual WebP bytes on the live wire and metadata alone in a new turn. */
async function assertImageResult(output, step, turn, state) {
	if (step.status === 'failed') {
		const result = JSON.parse(output);
		assert.equal(result.status, 'error');
		assert.match(result.message, new RegExp(step.reason, 'i'));
		return;
	}
	const resumed = turn > fixture.batches.length;
	const text = resumed ? output : output?.[0]?.text;
	assert.equal(typeof text, 'string');
	const receipt = {
		status: 'success', path: toolArguments(step, state).path, ...step.picture,
		note: 'The picture was shown in the turn that viewed it and is not kept in the conversation.',
	};
	assert.deepEqual(JSON.parse(text), receipt);
	if (resumed) return;
	assert.equal(output.length, 2);
	assert.equal(output[0].type, 'input_text');
	assert.equal(output[1].type, 'input_image');
	assert.equal(output[1].detail, 'high');
	const prefix = 'data:image/webp;base64,';
	assert.ok(output[1].image_url.startsWith(prefix));
	const base64 = output[1].image_url.slice(prefix.length);
	const preview = sharp(Buffer.from(base64, 'base64'));
	const { width, height, format, pages } = await preview.metadata();
	assert.deepEqual({ width, height, format, pages }, { ...step.picture, format: 'webp', pages: undefined });
	const pixel = await preview.extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
	assert.ok(pixel[0] > 190 && pixel[2] < 80, 'The preview should show the red first frame.');
	state.pictures.set(step.id, base64);
}

/** Creates the exact provider item for one planned coding tool action. */
function providerTool(step, state) {
	if (step.action) return { type: 'shell_call', action: step.action };
	if (step.operation) return { type: 'apply_patch_call', operation: step.operation };
	return { type: 'function_call', name: step.name ?? 'update_plan', arguments: JSON.stringify(toolArguments(step, state)) };
}

/** Sends workspace tool calls through the same Responses events a console agent consumes. */
async function provider(request, reply) {
	const state = current;
	try {
		assert.ok(state);
		assert.equal(request.url, '/v1/responses');
		assert.equal(request.method, 'POST');
		assert.equal(request.headers.authorization, 'Bearer ' + key);
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		assert.equal(body.model, fixture.model);
		assert.deepEqual(body.tools.map(tool => tool.name ?? tool.type).sort(), ['apply_patch', 'running_command', 'shell', 'update_plan', 'view_image']);
		assert.deepEqual(body.tools.find(tool => tool.type === 'shell').environment, { type: 'local' });
		const plan = body.tools.find(tool => tool.name === 'update_plan');
		assert.equal(plan.type, 'function');
		assert.deepEqual(plan.parameters.required, ['explanation', 'plan']);
		assert.equal(plan.parameters.properties.plan.maxItems, 50);
		assert.deepEqual(plan.parameters.properties.plan.items.properties.status.enum, ['pending', 'in_progress', 'completed']);
		const viewer = body.tools.find(tool => tool.name === 'view_image');
		assert.equal(viewer.type, 'function');
		assert.deepEqual(viewer.parameters.required, ['path']);
		assert.equal(viewer.parameters.properties.path.maxLength, 1000);
		const turn = state.calls++;
		assert.ok(turn <= fixture.batches.length + 1);
		await assertReplay(body.input, fixture.batches.slice(0, turn).flat(), turn, state);
		if (turn > fixture.batches.length) assert.ok(!JSON.stringify(body.input).includes('data:image/'));
		const edits = fixture.batches[turn];
		const answer = { type: 'message', id: 'msg_edit_' + turn, status: 'completed', role: 'assistant',
			content: [{ type: 'output_text', text: fixture.answer, annotations: [] }] };
		const output = edits ? edits.map(step => ({
			id: 'item_' + step.id, call_id: step.id, status: 'completed', ...providerTool(step, state),
		})) : [answer];
		const response = { id: 'rsp_edit_' + turn, object: 'response', created_at: 1, model: fixture.model, status: 'completed',
			output, usage: { input_tokens: 35, output_tokens: 5, total_tokens: 40 } };
		if (!body.stream) {
			reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
			return;
		}
		const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } }];
		for (const [output_index, item] of output.entries()) {
			events.push({ type: 'response.output_item.added', output_index, item });
			events.push({ type: 'response.output_item.done', output_index, item });
		}
		events.push({ type: 'response.completed', response });
		reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
			'data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n').join(''));
	} catch (error) {
		if (state) state.error ??= new Error(state.edition + ' provider request ' + state.calls + ' failed', { cause: error });
		reply.writeHead(422, { 'Content-Type': 'application/json' })
			.end(JSON.stringify({ error: { message: 'The local coding fixture rejected the request.' } }));
	}
}

/** Keeps a simulated provider on a private loopback port for this conformance run. */
async function listen(server, scheme) {
	servers.push(server);
	const ready = once(server, 'listening');
	server.listen(0, '127.0.0.1');
	await ready;
	return scheme + '://127.0.0.1:' + server.address().port + '/v1';
}

/** Runs a normal Notes console command and preserves the loopback assertion on provider failure. */
async function run(edition, env, args, state) {
	const result = await invoke(edition.command, [...edition.prefix, ...args], {
		cwd: edition.cwd, env, timeout: 30_000, maxBuffer: 5 << 20,
	}).catch(error => {
		throw state.error ?? new Error(edition.name + ' console failed', { cause: error });
	});
	if (state.error) throw state.error;
	return result.stdout;
}

/** Decodes the individual NDJSON events from one agent invocation. */
function events(output) {
	return output.trim().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
}

/** Checks real on-disk results including rejected edits and the private workspace boundary. */
async function checkFiles(workspace, outside) {
	for (const [name, contents] of Object.entries(fixture.result)) {
		if (contents === null) await assert.rejects(readFile(resolve(workspace, name)), { code: 'ENOENT' });
		else assert.equal(await readFile(resolve(workspace, name), 'utf8'), contents);
	}
	assert.equal(await readFile(outside, 'utf8'), 'outside the editing workspace\n');
	const trace = await readFile(resolve(workspace, '.runner-invocations'), 'utf8');
	assert.deepEqual(trace.trimEnd().split('\n'), fixture.invocations);
	const pid = Number((await readFile(resolve(workspace, '.timed-command-pid'), 'utf8')).trim());
	assert.ok(Number.isSafeInteger(pid) && pid > 1);
	assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

/** Installs the fixture's gateway, which runs known commands inside its disposable workspace. */
async function createRunner(directory) {
	const runner = resolve(directory, 'fixture-workspace-runner');
	await writeFile(runner, `#!/bin/sh
set -eu
test -z "\${OPENAI_API_KEY-}"
printf '%s\\n' "$1" >> .runner-invocations
case "$1" in
	"read draft") exec /bin/cat draft.md ;;
	nonzero) exit 3 ;;
	"long output") printf '%s' abcdefghijklmnopqrstuvwxy ;;
	"unicode output") printf '%s' '😀x😀' ;;
	warn) printf 'reviewed\\n' >&2 ;;
	wait)
		printf '%s\\n' "$$" > .timed-command-pid
		exec /bin/sleep 30 ;;
	"write forbidden") printf 'unexpected\\n' > forbidden.txt ;;
	*) exit 64 ;;
esac
`, { mode: 0o700 });
	return runner;
}

/** Creates ordinary images plus a linked file and an over-limit file for scope and size assertions. */
async function writeImages(workspace, directory) {
	const background = { r: 248, g: 18, b: 20 };
	const redImage = (width, height) => sharp({ create: { width, height, channels: 3, background } });
	const frameSize = 8 * 6 * 3;
	const red = Buffer.alloc(frameSize);
	const blue = Buffer.alloc(frameSize);
	for (let index = 0; index < frameSize; index += 3) {
		red[index] = 248;
		blue[index + 2] = 248;
	}
	const animation = () => sharp(Buffer.concat([red, blue]), {
		raw: { width: 8, height: 12, channels: 3, pageHeight: 6 },
	});
	const outsideImage = resolve(directory, 'outside-image.png');
	await Promise.all([
		redImage(128, 2304).png().toFile(resolve(workspace, 'portrait.png')),
		redImage(2304, 128).jpeg().toFile(resolve(workspace, 'landscape.jpg')),
		animation().gif({ delay: [100, 100] }).toFile(resolve(workspace, 'animated.gif')),
		animation().withIccProfile('srgb').webp({ delay: [100, 100] }).toFile(resolve(workspace, 'animated.webp')),
		writeFile(resolve(workspace, 'invalid.png'), 'not a picture'),
		redImage(8, 6).png().toFile(outsideImage),
		writeFile(resolve(workspace, 'oversized.png'), ''),
	]);
	assert.ok((await sharp(resolve(workspace, 'animated.webp')).metadata()).hasProfile);
	await symlink(outsideImage, resolve(workspace, 'outside-image.png'));
	await truncate(resolve(workspace, 'oversized.png'), 20_000_001);
}

/** Reads the fixture's saved AI rows to check that request audit and history omit the actual preview bytes. */
async function assertSavedImages(admin, schema, state) {
	const [tables] = await admin.query('SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?', [schema]);
	const values = [];
	for (const { name } of tables.filter(table => /(?:^|_)ai_/.test(table.name))) {
		const [rows] = await admin.query('SELECT * FROM ??.??', [schema, name]);
		values.push(...rows.flatMap(row => Object.values(row)));
	}
	const saved = JSON.stringify(values.map(value => Buffer.isBuffer(value) ? value.toString('utf8') : value));
	assert.ok(saved.includes('view_image'), 'The image call should be recorded.');
	assert.ok(saved.includes('portrait.png'), 'The saved receipt should identify the image.');
	assert.ok(!saved.includes('data:image/'), 'Image URLs leaked into AI audit or history.');
	assert.ok(!/kind\\?"\s*:\s*\\?"tool_output/.test(saved), 'The transient image item leaked into the request audit.');
	for (const picture of state.pictures.values()) {
		assert.ok(!saved.includes(picture), 'Preview bytes leaked into AI audit or history.');
		const bytes = Buffer.from(picture, 'base64');
		assert.ok(!values.some(value => Buffer.isBuffer(value) && value.includes(bytes)), 'A raw preview leaked into durable storage.');
	}
}

/** Creates a local editing workspace and resumes the saved conversation in a fresh process. */
async function exercise({ edition, env, root, admin, schema }, urls, cert) {
	const directory = resolve(root, edition.name);
	const workspace = resolve(directory, 'editing-workspace');
	const outside = resolve(directory, 'outside.md');
	await mkdir(workspace, { recursive: true });
	for (const [name, contents] of Object.entries(fixture.prior)) {
		if (contents !== null) await writeFile(resolve(workspace, name), contents);
	}
	await writeFile(outside, 'outside the editing workspace\n');
	await symlink(outside, resolve(workspace, 'outside-link.md'));
	await writeImages(workspace, directory);
	const base = edition.name === 'Go' ? urls.secure : urls.http;
	const runner = await createRunner(directory);
	const settings = {
		...env, APP_KEY: 'base64:' + Buffer.alloc(32, 7).toString('base64'),
		DB3_NOTES_CODING_ROOT: workspace, DB3_NOTES_SHELL_RUNNER: runner,
		DB3_NOTES_FILES: resolve(directory, 'media'), DB3_DEMO_DATA_ROOT: directory,
		DB3_DEMO_AI_MODE: 'live', AI_PROVIDER_CHAIN: '', AI_PROVIDER_DISABLED: '',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '', DB3_NOTES_ASSISTANT_PROVIDERS: '', DB3_NOTES_AI_OUTPUT_BUDGET: '',
		DB3_AI_BASE_URL: base, DB3_AI_CA_FILE: cert, DB3_AI_API_KEY: key, DB3_AI_MODEL: fixture.model,
		OPENAI_BASE_URL: base, OPENAI_API_KEY: key, OPENAI_MODEL: fixture.model,
		OPENAI_AGENTS_TRACING_DISABLED: 'true', NO_PROXY: '127.0.0.1',
	};
	const state = current = { calls: 0, edition: edition.name, workspace: await realpath(workspace), pictures: new Map() };
	const listCommand = { TypeScript: ['agents:list', '--json'], Go: ['-agents-list'], Rust: ['--agents-list'] };
	const editOnly = JSON.parse(await run(edition, { ...settings, DB3_NOTES_SHELL_RUNNER: '' }, listCommand[edition.name], state));
	assert.deepEqual(editOnly.agents.find(agent => agent.name === fixture.name)?.tools, ['apply_patch', 'update_plan', 'view_image']);
	const listing = JSON.parse(await run(edition, settings, listCommand[edition.name], state));
	const editor = listing.agents.find(agent => agent.name === fixture.name);
	assert.deepEqual(editor?.tools, ['apply_patch', 'update_plan', 'view_image', 'shell', 'running_command']);
	const firstOutput = await run(edition, settings, ['agents:run', fixture.name, '--message', fixture.prompt], state);
	assert.ok(!firstOutput.includes('data:image/'), 'The console should publish receipts instead of picture data.');
	for (const picture of state.pictures.values()) assert.ok(!firstOutput.includes(picture));
	const first = events(firstOutput);
	const complete = first.at(-1);
	assert.equal(complete?.type, 'run.completed');
	assert.equal(complete.finalOutput, fixture.answer);
	assert.deepEqual(first.filter(event => event.type === 'tool.calling').map(event => event.id),
		fixture.batches.flat().map(step => step.id));
	for (const edit of fixture.batches.flat()) {
		const terminal = edit.status === 'failed' ? 'tool.error' : 'tool.success';
		const result = first.find(event => event.id === edit.id && event.type === terminal);
		assert.ok(result, 'Missing ' + terminal + ' for ' + edit.id);
		if (edit.arguments) {
			const call = first.find(event => event.id === edit.id && event.type === 'tool.calling');
			assert.equal(call?.toolName, edit.name ?? 'update_plan');
			assert.deepEqual(call.arguments, toolArguments(edit, state));
			if (!edit.name) assert.equal(result.result, 'Plan updated');
		}
	}
	assert.equal(state.pictures.size, 4);
	await assertSavedImages(admin, schema, state);
	await checkFiles(workspace, outside);
	for (const name of ['portrait.png', 'landscape.jpg', 'animated.gif', 'animated.webp']) {
		await rm(resolve(workspace, name));
	}
	const second = events(await run(edition, settings, ['agents:run', fixture.name, '--message', fixture.followUp,
		'--conversation', complete.conversationId], state));
	assert.equal(second.at(-1)?.type, 'run.completed');
	assert.equal(second.at(-1)?.conversationId, complete.conversationId);
	assert.equal(state.calls, fixture.batches.length + 2);
	await checkFiles(workspace, outside);
	await assertSavedImages(admin, schema, state);
	console.log(edition.name + ' Notes ran all four coding tools and replayed their receipts without image data.');
}

const tls = await mkdtemp(resolve(tmpdir(), 'db3-notes-editor-tls-'));
try {
	const privateKey = resolve(tls, 'loopback.key');
	const certificate = resolve(tls, 'loopback.pem');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', privateKey, '-out', certificate],
	{ stdio: 'ignore', timeout: 15_000 });
	const urls = { http: await listen(http(provider), 'http'),
		secure: await listen(https({ key: await readFile(privateKey), cert: await readFile(certificate) }, provider), 'https') };
	await withNotesDatabase(go, rust, scenario => verifyCompatibilityCase('ai.coding-editor.v1', scenario.edition.name,
		() => exercise(scenario, urls, certificate)), { rustFeatures: ['image-processing'] });
} finally {
	for (const server of servers) {
		const closed = new Promise(accept => server.close(accept));
		server.closeAllConnections();
		await closed;
	}
	await rm(tls, { recursive: true, force: true });
}
