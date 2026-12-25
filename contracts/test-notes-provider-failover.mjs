import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'mysql2/promise';
import { agentMarkdownWithCitations } from '@db3.ai/pure';
import { availablePort, bounded, notesAiRoles, prepare, request, start, verifyCompatibilityCase } from './notes-process-fixture.mjs';
import { applyCreditCommand, applyInvoiceCommand } from './notes-billing-fixture.mjs';
import { readNotesConversationSnapshot } from './notes-conversation-viewer.mjs';

const [goCheckout, rustCheckout, ...options] = process.argv.slice(2);
const mode = options[0] ?? '';
const fileSearchOnly = mode === '--file-search';
const inactivityOnly = mode === '--inactivity';
const chatAccountsOnly = mode === '--chat-accounts';
const previewOnly = mode === '--request-preview';
const approvalOnly = mode === '--output-approval';
const modelInputOnly = mode === '--model-input';
const caseId = new Map([
	['', 'ai.provider-failover.v1'],
	['--inactivity', 'ai.provider-inactivity.v1'],
	['--file-search', 'ai.hosted-file-search.v1'],
	['--chat-accounts', 'ai.chat-provider-accounts.v1'],
	['--request-preview', 'ai.agent-request-preview.v1'],
	['--output-approval', 'ai.agent-output-approval.v1'],
	['--model-input', 'ai.agent-model-input.v1'],
]).get(mode);
assert.ok(goCheckout && rustCheckout && options.length <= 1 && caseId,
	'Supply the Go and Rust checkouts, optionally with --file-search, --inactivity, --chat-accounts, --request-preview, --output-approval or --model-input.');
const database = new URL(process.env.DB3_TEST_DATABASE_URL);
assert.ok(['mysql:', 'mariadb:'].includes(database.protocol) && database.hostname === '127.0.0.1', 'Use a disposable MariaDB server on loopback.');
const fixture = JSON.parse(await readFile(new URL('fixtures/notes-provider-failover-v1.json', import.meta.url), 'utf8'));
const inactivity = JSON.parse(await readFile(new URL('fixtures/notes-provider-inactivity-v1.json', import.meta.url), 'utf8'));
const root = await mkdtemp(resolve(tmpdir(), 'db3-notes-failover-'));
const go = resolve(goCheckout);
const rust = resolve(rustCheckout);
const servers = [];
const runs = new Map();
const runFile = promisify(execFile);
let admin;

/** Opens the note owner's credit wallet through the regular operator console. */
function noteCreditWallet(edition, env, directory, origin, cookie, note) {
	return ownerCreditWallet(edition, env, directory, origin, cookie, 'note:' + note);
}

/** Binds the real operator console to one wallet of the signed-in owner. */
async function ownerCreditWallet(edition, env, directory, origin, cookie, wallet) {
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const ref = { ownerId: user.id, wallet, bucket: 'ai', at: new Date().toISOString() };
	const invoke = notesConsole(edition, env);
	return input => applyCreditCommand(invoke, directory, { ...ref, ...input });
}

/** Runs the real Notes console without opening another web or worker process. */
function notesConsole(edition, env) {
	return async function invoke(...args) {
		const { stdout } = await runFile(edition.command, [...edition.prefix, ...args], { cwd: edition.cwd, env, timeout: 30_000 });
		return JSON.parse(stdout);
	};
}

/** Starts a tracked, loopback-only synthetic provider listener. */
async function listen(server) {
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

/** Shapes a bounded JSON error with optional measured usage from an attempted provider call. */
function reject(reply, status, code, usage) {
	reply.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({
		error: { code, message: 'Simulated provider refusal' }, ...(usage ? { usage } : {}),
	}));
}

/** Sends the same tool request or assistant answer in the actual transport selected by the edition. */
function complete(reply, endpoint, body, sequence, provider, { text, tool, hosted, cite, fileSearch, citeFile, observedUsage }) {
	const id = `fixture_${sequence}`;
	const toolName = typeof tool === 'string' ? tool : 'read_saved_note';
	const callId = typeof tool === 'string' ? `call_${tool}` : 'call_read_note';
	const usage = {
		...(observedUsage ?? (hosted || fileSearch ? fixture.hostedSearch.usage : fixture.completedUsage)),
		...(provider === 'openrouter' ? { cost: fixture.openRouterCostUSD } : {}),
		...(provider === 'xai' ? { cost_in_usd_ticks: fixture.chatAccounts.xaiCostTicks } : {}),
	};
	if (endpoint === 'chat/completions') {
		const message = tool ? { role: 'assistant', content: null, tool_calls: [
			{ id: callId, type: 'function', function: { name: toolName, arguments: '{}' } },
		] } : { role: 'assistant', content: text };
		const observed = {
			prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
			...(usage.cost === undefined ? {} : { cost: usage.cost }),
			...(usage.cost_in_usd_ticks === undefined ? {} : { cost_in_usd_ticks: usage.cost_in_usd_ticks }),
		};
		completeChat(reply, body, id, message, tool ? 'tool_calls' : 'stop', observed);
		return;
	}
	const item = tool
		? { type: 'function_call', id: `item_${id}`, status: 'completed', call_id: callId, name: toolName, arguments: '{}' }
		: { type: 'message', id: `item_${id}`, role: 'assistant', status: 'completed',
			content: [{ type: 'output_text', text, annotations: [] }] };
	if (item.type === 'message' && (hosted || cite)) {
		const { title, url } = fixture.hostedSearch;
		const start_index = text.indexOf('[1]');
		assert.ok(start_index >= 0);
		item.content[0].annotations = [{ type: 'url_citation', url, title, start_index, end_index: start_index + 3 }];
	}
	if (item.type === 'message' && citeFile) {
		item.content[0].annotations = [{ type: 'file_citation', file_id: fixture.fileSearch.fileId, filename: fixture.fileSearch.title, index: 0 }];
	}
	const output = fileSearch ? [fileSearchReceipt(id), item] : hosted ? hostedSearchOutput(item, id) : [item];
	const response = { id, object: 'response', created_at: 1, model: body.model, status: 'completed', output, error: null, usage };
	if (!body.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
		return;
	}
	const events = [
		{ type: 'response.created', response: { ...response, output: [], usage: null, status: 'in_progress' } },
		...output.flatMap((current, output_index) => [
			{ type: 'response.output_item.added', output_index, item: current },
			{ type: 'response.output_item.done', output_index, item: current },
		]),
		{ type: 'response.completed', response },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event, sequence_number) =>
		`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

/** Sends Chat Completions usage alongside a buffered response or after the final streamed choice. */
function completeChat(reply, body, id, message, finishReason, usage) {
	const fields = { id, model: body.model, created: 1 };
	if (!body.stream) {
		reply.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
			...fields, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finishReason }], usage,
		}));
		return;
	}
	const delta = message.tool_calls
		? { role: 'assistant', tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) }
		: message;
	const frames = [
		{ choices: [{ index: 0, delta, finish_reason: null }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
		{ choices: [], usage },
	];
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
		frames.map(frame => `data: ${JSON.stringify({ ...fields, object: 'chat.completion.chunk', ...frame })}\n\n`).join('')
		+ 'data: [DONE]\n\n',
	);
}

/** Returns one priced search, one page open and one failed billed search before the response's assistant item. */
function hostedSearchOutput(item, id) {
	const { url } = fixture.hostedSearch;
	return [
		{ type: 'web_search_call', id: `${id}_search`, status: 'completed',
			action: { type: 'search', query: 'deployment handover guide', sources: [{ type: 'url', url }] } },
		{ type: 'web_search_call', id: `${id}_open`, status: 'completed', action: { type: 'open_page', url } },
		{ type: 'web_search_call', id: `${id}_failed`, status: 'failed', action: { type: 'search', query: 'second guide' } },
		item,
	];
}

/** Supplies the actual native Responses receipt for a search against the fixture corpus. */
function fileSearchReceipt(id) {
	return { type: 'file_search_call', id: `${id}_files`, status: 'completed', queries: [fixture.fileSearch.query], results: null };
}

/** Flushes a complete Responses frame while keeping the test connection open. */
function writeEvent(reply, event, sequence_number) {
	reply.write(`data: ${JSON.stringify({ ...event, sequence_number })}\n\n`);
}

/** Simulates silent headers, silent SSE and active SSE without sleeping through an application deadline. */
async function simulateInactivity(reply, run, provider, endpoint, body, sequence) {
	assert.ok(endpoint === 'responses' || endpoint === 'chat/completions');
	const closed = once(reply, 'close');
	run.streams.push(closed);
	switch (run.current) {
		case 'inactivityFallback':
			if (provider === 'openai') return;
			complete(reply, endpoint, body, sequence, provider, { text: inactivity.completed });
			return;
		case 'inactivityRetry':
			if (provider === 'openrouter') {
				reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
				reply.flushHeaders();
			}
			return;
	}
	assert.equal(provider, 'openai');
	assert.equal(body.stream, true);
	if (endpoint === 'chat/completions') {
		await streamChatInactivity(reply, run.current, body.model);
		return;
	}
	const id = 'resp_inactivity';
	const active = { id, object: 'response', created_at: 1, model: body.model, status: 'in_progress', output: [], error: null, usage: null };
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	writeEvent(reply, { type: 'response.created', response: active }, 0);
	if (run.current === 'inactivityAfterEvent') return;
	if (run.current === 'inactivityAfterText') {
		const item = { type: 'message', id: 'msg_inactivity', role: 'assistant', status: 'in_progress', content: [] };
		writeEvent(reply, { type: 'response.output_item.added', output_index: 0, item }, 1);
		writeEvent(reply, { type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0,
			part: { type: 'output_text', text: '', annotations: [] } }, 2);
		writeEvent(reply, { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: inactivity.partial }, 3);
		return;
	}
	assert.equal(run.current, 'inactivityProgress');
	for (let frame = 1; frame <= inactivity.progressFrames; frame++) {
		await delay(inactivity.frameIntervalMs);
		if (reply.destroyed) return;
		writeEvent(reply, { type: 'response.in_progress', response: active }, frame);
	}
	const item = { type: 'message', id: 'msg_inactivity', role: 'assistant', status: 'completed',
		content: [{ type: 'output_text', text: inactivity.completed, annotations: [] }] };
	const response = { ...active, status: 'completed', output: [item], usage: fixture.completedUsage };
	writeEvent(reply, { type: 'response.output_item.added', output_index: 0, item }, inactivity.progressFrames + 1);
	writeEvent(reply, { type: 'response.output_item.done', output_index: 0, item }, inactivity.progressFrames + 2);
	writeEvent(reply, { type: 'response.completed', response }, inactivity.progressFrames + 3);
	reply.end();
}

/** Mirrors the same progress and stop boundaries for Chat Completions accounts. */
async function streamChatInactivity(reply, scenario, model) {
	reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
	const head = { id: 'chatcmpl_inactivity', object: 'chat.completion.chunk', created: 1, model };
	/** Sends one valid assistant delta from the active attempt. */
	function send(delta, finish_reason = null) {
		reply.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
	}
	send({ role: 'assistant' });
	if (scenario === 'inactivityAfterEvent') return;
	if (scenario === 'inactivityAfterText') {
		send({ content: inactivity.partial });
		return;
	}
	assert.equal(scenario, 'inactivityProgress');
	for (let frame = 0; frame < inactivity.progressFrames; frame++) {
		await delay(inactivity.frameIntervalMs);
		if (reply.destroyed) return;
		send({});
	}
	send({ content: inactivity.completed });
	send({}, 'stop');
	const usage = { prompt_tokens: fixture.completedUsage.input_tokens, completion_tokens: fixture.completedUsage.output_tokens,
		total_tokens: fixture.completedUsage.total_tokens };
	reply.end(`data: ${JSON.stringify({ ...head, choices: [], usage })}\n\ndata: [DONE]\n\n`);
}

/** Validates each actual attempt, including route eligibility, model, wire fields and account secret. */
async function simulate(req, reply) {
	const [, edition, provider, version, ...path] = req.url.split('/');
	const run = runs.get(edition);
	const endpoint = path.join('/');
	try {
		assert.ok(run && fixture.modelByProvider[provider] && version === 'v1' && req.method === 'POST');
		assert.equal(req.headers.authorization, `Bearer failover-test-${provider}`);
		let raw = '';
		for await (const chunk of req) {
			raw += chunk.toString();
			assert.ok(raw.length < 100_000);
		}
		const body = JSON.parse(raw);
		assert.equal(body.model, (run.models ?? fixture.modelByProvider)[provider]);
		const current = run.current;
		const sequence = run.calls.push(provider);
		if (inactivityOnly) {
			await simulateInactivity(reply, run, provider, endpoint, body, sequence);
			return;
		}
		if (current === 'chatAccount') {
			simulateChatAccount(reply, run.chatAccount, provider, endpoint, body, sequence);
			return;
		}
		if (current === 'accountSummary' || current === 'accountAgent') {
			if (sequence === 1) {
				assert.equal(provider, 'openai');
				run.creditReached.resolve();
				await run.creditRelease.promise;
				if (current === 'accountSummary') reject(reply, 503, 'service_unavailable');
				else complete(reply, endpoint, body, sequence, provider, { tool: true });
			} else {
				assert.equal(sequence, 2);
				if (current === 'accountSummary') {
					assert.equal(endpoint, 'responses');
					assert.equal(provider, 'openrouter');
					complete(reply, endpoint, body, sequence, provider, { text: fixture.plain.reply });
				} else {
					assert.equal(provider, 'openai');
					assert.ok(JSON.stringify(body.input ?? body.messages).includes(fixture.plain.title));
					complete(reply, endpoint, body, sequence, provider, { text: fixture.agent.reply });
				}
			}
			return;
		}
		if (current === 'previewLive') {
			assert.equal(provider, 'openai');
			assert.equal(sequence, 1);
			run.liveRequest = body;
			complete(reply, endpoint, body, sequence, provider, { text: fixture.creditHandoff.reply });
			return;
		}
		if (current === 'modelInput') {
			assert.equal(provider, 'openai');
			run.modelInputs.push(handoffModelRequest(body));
			if (run.inputAdmitted) {
				run.suspendedReply = reply;
				run.inputAdmitted.resolve();
				return;
			}
			complete(reply, endpoint, body, sequence, provider, { text: fixture.creditHandoff.reply });
			return;
		}
		if (current === 'creditHandoff') {
			assert.equal(provider, 'openai');
			assert.ok(endpoint === 'responses' || endpoint === 'chat/completions');
			assert.equal(sequence, 1);
			assert.equal(body.max_output_tokens ?? body.max_tokens, fixture.creditHandoff.outputTokens);
			assert.equal(body.tools?.length ?? 0, 0);
			const messages = body.input ?? body.messages;
			assert.ok(JSON.stringify(messages).includes(fixture.plain.body));
			assert.match(JSON.stringify([body.instructions, messages]), /Prepare a brief handoff/);
			run.creditReached.resolve();
			await run.creditRelease.promise;
			complete(reply, endpoint, body, sequence, provider, { text: fixture.creditHandoff.reply });
			return;
		}
		if (current === 'creditNested') {
			const { summary, reply: answer, usage } = fixture.nestedCredits;
			assert.equal(provider, 'openai');
			assert.equal(endpoint, 'responses');
			assert.ok(sequence <= 3);
			if (sequence === 1) {
				assert.ok(body.tools.some(tool => tool.type === 'function' && tool.name === 'summarise_saved_note'));
				complete(reply, endpoint, body, sequence, provider, { tool: 'summarise_saved_note' });
			} else if (sequence === 2) {
				assert.equal(body.max_output_tokens, 400);
				assert.match(body.instructions, /Summarise the supplied note/);
				assert.ok(JSON.stringify(body.input).includes(fixture.plain.body));
				complete(reply, endpoint, body, sequence, provider, { text: summary, observedUsage: usage });
			} else {
				assert.ok(body.max_output_tokens <= fixture.creditBudget.outputTokens);
				const result = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_summarise_saved_note');
				assert.ok(result && JSON.stringify(result).includes(summary));
				complete(reply, endpoint, body, sequence, provider, { text: answer });
			}
			return;
		}
		if (current === 'creditFailure' || current === 'creditStop') {
			assert.equal(provider, 'openai');
			assert.equal(endpoint, 'responses');
			assert.ok(sequence === 1 || sequence === 2, 'A terminal turn may not call the provider again.');
			if (sequence === 1) {
				complete(reply, endpoint, body, sequence, provider, { tool: true });
				return;
			}
			if (current === 'creditStop') {
				run.creditReached.resolve();
				await run.creditRelease.promise;
			}
			if (!reply.destroyed) reject(reply, 400, 'context_length_exceeded');
			return;
		}
		if (current === 'creditRace' || current === 'creditCap' || current === 'creditDirect') {
			assert.equal(provider, 'openai');
			assert.equal(endpoint, 'responses');
			assert.equal(body.max_output_tokens, fixture.creditBudget.outputTokens);
			assert.equal(sequence, 1, 'The denied call may not reach the provider.');
			if (current === 'creditRace') {
				run.creditReached.resolve();
				await run.creditRelease.promise;
			}
			complete(reply, endpoint, body, sequence, provider,
				current === 'creditCap' ? { tool: true } : { text: fixture.agent.reply });
			return;
		}
		if (current === 'hostedRecovery' || current === 'fileSearchRecovery') {
			const files = current === 'fileSearchRecovery';
			assert.equal(provider, 'openai');
			assert.equal(endpoint, 'responses');
			if (files) {
				assert.equal(body.max_tool_calls, 2);
				const requested = body.tools.filter(tool => tool.type === 'file_search');
				assert.equal(requested.length, 1);
				assert.deepEqual(requested[0].vector_store_ids, [fixture.fileSearch.store]);
				assert.equal(requested[0].max_num_results, 3);
				assert.ok(!body.include?.includes('file_search_call.results'), 'Notes does not retain retrieved chunks by default.');
			}
			if (sequence === 1) {
				if (files) assert.ok(JSON.stringify(body.input).includes(fixture.fileSearch.message));
				await run.pauseNoteRead();
				complete(reply, endpoint, body, sequence, provider, { tool: true, hosted: !files, fileSearch: files });
				run.firstMixedResponse.resolve();
			} else {
				assert.equal(sequence, 2, 'Recovery may send only the model follow-up.');
				if (files) {
					assert.deepEqual(body.input.filter(item => item.type === 'file_search_call').map(item => ({ ...item, results: item.results ?? null })),
						[fileSearchReceipt('fixture_1')]);
				} else {
					assert.deepEqual(body.input.filter(item => item.type === 'web_search_call')
						.map(item => ({ id: item.id, status: item.status, action: item.action })),
						hostedSearchOutput(null, 'fixture_1').slice(0, 3).map(({ type, ...item }) => item));
				}
				assert.equal(body.input.filter(item => item.type === 'function_call' && item.call_id === 'call_read_note').length, 1);
				const results = body.input.filter(item => item.type === 'function_call_output' && item.call_id === 'call_read_note');
				assert.equal(results.length, 1);
				assert.ok(JSON.stringify(results[0].output).includes(fixture.plain.body), 'The replacement worker recovered the authorized note read.');
				complete(reply, endpoint, body, sequence, provider, {
					text: files ? fixture.fileSearch.reply : fixture.hostedSearch.reply, cite: !files, citeFile: files,
				});
			}
			return;
		}
		if (current === 'hosted') {
			assert.equal(provider, 'openai');
			assert.equal(endpoint, 'responses');
			assert.equal(body.max_tool_calls, 3);
			assert.ok(body.include.includes('web_search_call.action.sources'));
			assert.ok(body.tools.some(tool => tool.type === 'function' && tool.name === 'read_saved_note'));
			assert.ok(body.tools.some(tool => tool.type === 'web_search' && tool.search_context_size === 'low'));
			assert.ok(JSON.stringify(body.input).includes(fixture.hostedSearch.message));
			complete(reply, endpoint, body, sequence, provider, { text: fixture.hostedSearch.reply, hosted: true });
			return;
		}
		if (current === 'agent') {
			const messages = body.input ?? body.messages;
			assert.ok(Array.isArray(messages));
			const result = messages.find(item => item.type === 'function_call_output' && item.call_id === 'call_read_note'
				|| item.role === 'tool' && item.tool_call_id === 'call_read_note');
			if (!result) assert.ok(JSON.stringify(messages).includes(fixture.agent.message));
			if (provider !== 'openrouter') {
				reject(reply, 503, 'service_unavailable');
			} else {
				if (result) {
					assert.ok(JSON.stringify(result).includes(fixture.plain.title));
					assert.ok(JSON.stringify(result).includes(fixture.plain.body));
				}
				complete(reply, endpoint, body, sequence, provider, result ? { text: fixture.agent.reply } : { tool: true });
			}
			return;
		}
		const note = fixture[current];
		assert.equal(endpoint, 'responses');
		assert.equal(body.input, `${note.title}\n\n${note.body}`);
		assert.equal(body.store, false);
		assert.equal(body.service_tier, provider === 'openai' ? 'default' : undefined);
		assert.equal(provider === 'groq', false, 'A chat-only provider must be skipped for direct generation.');
		if (current === 'authentication' || current === 'contextLimit') {
			assert.equal(provider, 'openai');
			reject(reply, current === 'authentication' ? 401 : 400,
				current === 'authentication' ? 'invalid_api_key' : 'context_length_exceeded');
		} else if (!chatAccountsOnly && (run.profile === 'configured' ? provider === 'openrouter' && current === 'plain' : run.profile !== 'empty' && provider === 'openai')) {
			const conflict = current === 'structured' || run.profile === 'configured';
			reject(reply, conflict ? 409 : 503, conflict ? 'conflict' : 'service_unavailable', fixture.failedUsage);
		} else {
			if (current === 'structured') assert.equal(body.text.format.name, 'note_summary');
			complete(reply, endpoint, body, sequence, provider, { text: current === 'structured' ? JSON.stringify(note.data) : note.reply });
		}
	} catch (error) {
		if (run) run.error ??= error;
		reject(reply, 500, 'invalid_fixture_request');
	}
}

/** Validates Chat tool turns and forces earlier accounts to fail before the selected one can act. */
function simulateChatAccount(reply, account, provider, endpoint, body, sequence) {
	assert.equal(endpoint, 'chat/completions');
	assert.equal(provider, account.calls[sequence - 1]);
	assert.ok(Array.isArray(body.messages));
	if (provider !== account.provider) {
		reject(reply, 503, 'service_unavailable');
		return;
	}
	if (body.stream) assert.equal(body.stream_options?.include_usage, true);
	const result = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call_read_note');
	if (sequence === account.calls.length) {
		assert.ok(result, 'The local note tool result must reach the same Chat account.');
		const toolOutput = JSON.stringify(result);
		assert.ok(toolOutput.includes(fixture.plain.title));
		assert.ok(toolOutput.includes(fixture.plain.body));
		complete(reply, endpoint, body, sequence, provider, { text: account.reply });
	} else {
		assert.equal(result, undefined);
		assert.ok(body.tools.some(tool => tool.function?.name === 'read_saved_note'));
		assert.ok(JSON.stringify(body.messages).includes(fixture.agent.message));
		complete(reply, endpoint, body, sequence, provider, { tool: true });
	}
}

/** Runs a worker without blocking the fixture's provider listener. */
async function work(edition, env, run) {
	try {
		await runFile(edition.command, edition.worker, { cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL' });
	} catch (error) {
		assert.ifError(run.error);
		throw new Error(`${edition.name} Notes worker failed after calls to ${run.calls.join(', ')}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, { cause: error });
	}
}

/** Normalizes audit storage for each real attempt's identity, measured token count and nullable cost. */
async function attempts(edition, schema, id) {
	if (edition === 'TypeScript') {
		const [rows] = await admin.query(`SELECT provider,model,status,total_tokens AS tokens,cost_usd AS cost FROM ${schema}.ai_requests
			WHERE id=? OR parent_ai_request_id=? ORDER BY status DESC,provider`, [id, id]);
		return rows;
	}
	if (edition === 'Go') {
		const [rows] = await admin.query(`SELECT provider,model,status,total_tokens AS tokens,cost_usd AS cost FROM ${schema}.db3_go_ai_provider_attempts
			WHERE request_id=? ORDER BY status DESC,provider`, [id]);
		return rows;
	}
	const [rows] = await admin.query(`SELECT provider,model,status,JSON_VALUE(response,'$.usage.total_tokens') AS tokens,JSON_VALUE(response,'$.usage.cost_usd') AS cost
		FROM ${schema}.db3_ai_requests WHERE parent_request_id=? ORDER BY status DESC,provider`, [id]);
	return rows;
}

/** Exercises the three Chat accounts through ordinary Notes admission and isolated workers. */
async function exerciseChatAccounts(edition, env, run, origin, cookie, note) {
	run.current = 'plain';
	const path = `/api/notes/${note}`;
	const direct = await request(origin, path + '/summarise', 200, { method: 'POST', cookie });
	assert.ifError(run.error);
	assert.equal(direct.data.text, fixture.plain.reply);
	assert.deepEqual(run.calls, ['openai']);
	const deliveries = [];
	const providers = fixture.chatAccounts.providers;
	for (const [index, provider] of providers.entries()) {
		const account = { provider, calls: [...providers.slice(0, index), provider, provider], reply: `${fixture.agent.reply} ${provider}.` };
		run.current = 'chatAccount';
		run.chatAccount = account;
		run.calls.length = 0;
		const conversation = path + '/conversation';
		const { data: queued } = await request(origin, conversation + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: `chat-account-${provider}`, body: { message: fixture.agent.message },
		});
		await work(edition, env, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, account.calls);
		const resultPath = `${conversation}/${queued.conversationId}/runs/${queued.requestId}`;
		deliveries.push({ ...account, requestId: queued.requestId, resultPath });
	}
	return deliveries;
}

/** Reads saved replies, usage and account identity via the replacement web host and its database. */
async function verifyChatAccountReceipts(edition, schema, origin, cookie, deliveries) {
	for (const { provider, calls, reply, requestId, resultPath } of deliveries) {
		const { data: completed } = await request(origin, resultPath, 200, { cookie });
		assert.equal(completed.status, 'completed');
		assert.equal(completed.text, reply);
		const { data: usage } = await request(origin, resultPath + '/usage', 200, { cookie });
		assert.equal(usage.providerRequestCount, calls.length);
		assert.equal(usage.inputTokens, 2 * fixture.completedUsage.input_tokens);
		assert.equal(usage.outputTokens, 2 * fixture.completedUsage.output_tokens);
		if (provider === 'xai') assert.equal(usage.knownCostUSD, fixture.chatAccounts.xaiKnownCostUSD);
		const records = await attempts(edition.name, schema, requestId);
		const recordedModels = records.filter(row => row.provider === provider && row.status === 'completed').map(row => String(row.model));
		assert.deepEqual([...new Set(recordedModels)], [fixture.modelByProvider[provider]],
			`${edition.name} must record the successful ${provider} account and model.`);
	}
}

/** Normalizes terminal provider action receipts from the saved conversation after web replacement. */
async function searchReceipts(edition, schema, conversation, files = false) {
	if (edition === 'TypeScript') {
		const [rows] = await admin.query(`SELECT tool_call_id AS id,tool_state AS state FROM ${schema}.ai_messages
			WHERE conversation_id=? AND tool_name=? AND tool_state IN ('success','error')`, [conversation, files ? 'file_search_call' : 'web_search_call']);
		return rows.map(({ id, state }) => [id.split('_').at(-1), state]).sort();
	}
	const table = edition === 'Go' ? 'db3_go_ai_messages' : 'db3_ai_messages';
	const [rows] = await admin.query(`SELECT item FROM ${schema}.${table} WHERE conversation_id=?`, [conversation]);
	return rows.flatMap(({ item }) => {
		const value = typeof item === 'string' || Buffer.isBuffer(item) ? JSON.parse(item) : item;
		const receipts = edition === 'Go' ? value[files ? 'hostedFileSearches' : 'hostedSearches'] ?? []
			: value.kind === 'hosted_tool_call' && value.call?.type === (files ? 'file_search' : 'web_search') ? [value.call] : [];
		return receipts.map(({ id, status }) => [id.split('_').at(-1), status === 'completed' ? 'success' : 'error']);
	}).sort();
}

/** Waits for both durable parts of the mixed response while the application tool's read is blocked. */
async function waitForMixedCheckpoint(edition, schema, receipt, run, files = false) {
	const query = {
		TypeScript: `SELECT COUNT(*) AS calls FROM ${schema}.ai_messages WHERE ai_request_id=? AND tool_call_id='call_read_note' AND tool_state='calling'`,
		Go: `SELECT COUNT(*) AS calls FROM ${schema}.db3_go_ai_messages WHERE request_id=? AND JSON_VALUE(item,'$.Calls[0].ID')='call_read_note'`,
		Rust: `SELECT COUNT(*) AS calls FROM ${schema}.db3_ai_run_items WHERE run_id=? AND JSON_VALUE(item,'$.kind')='tool_call' AND JSON_VALUE(item,'$.id')='call_read_note'`,
	}[edition.name];
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		assert.ifError(run.error);
		const [[{ calls }]] = await admin.query(query, [receipt.requestId]);
		if (Number(calls) === 1 && (await searchReceipts(edition.name, schema, receipt.conversationId, files)).length === (files ? 1 : 3)) return;
		await delay(50);
	}
	assert.fail(edition.name + ' did not save the local tool call and all hosted actions before reading the note');
}

/** Expires the dead worker's lease in the fixture database so a separate process can reclaim the same delivery. */
async function expireMixedDelivery(edition, schema, jobId) {
	const statement = {
		TypeScript: `UPDATE ${schema}.jobs SET reserved_at=1 WHERE id=? AND reserved_at IS NOT NULL`,
		Go: `UPDATE ${schema}.db3_go_jobs SET lease_until=UTC_TIMESTAMP(6) WHERE id=? AND state='running'`,
		Rust: `UPDATE ${schema}.db3_queue_jobs SET lease_until_ms=0 WHERE id=? AND status='running'`,
	}[edition.name];
	const [result] = await admin.query(statement, [jobId]);
	assert.equal(result.affectedRows, 1);
}

/** Simulates a wallet write failure while keeping the scoped provider audit writable. */
async function pauseCreditDebit(schema, operation, table = 'db3_credit_spends') {
	const trigger = schema + '.pause_ai_credit';
	await admin.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ${schema}.${table}
		FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Synthetic wallet write failure'`);
	try {
		return await operation();
	} finally {
		await admin.query(`DROP TRIGGER ${trigger}`);
	}
}

/** Creates a private note and connects its owner-only wallet through the real console. */
async function creditNote(edition, env, directory, origin, cookie) {
	const { title, body } = fixture.plain;
	const { data: { note } } = await request(origin, '/api/notes', 201, { method: 'POST', cookie, body: { title, body } });
	const wallet = await noteCreditWallet(edition, env, directory, origin, cookie, note.id);
	return { id: note.id, wallet, path: `/api/notes/${note.id}/conversation` };
}

/** Reads per-note debits from the edition's real wallet ledger. */
async function noteDebits(edition, schema, id) {
	return walletDebits(edition, schema, 'note:' + id);
}

/** Reads one named wallet's durable receipts, without conflating it with the owner's other wallets. */
async function walletDebits(edition, schema, wallet) {
	const [debits] = await admin.query(edition.name === 'TypeScript'
		? `SELECT credits,source,\`key\` AS receipt FROM ${schema}.billing_credit_spends WHERE wallet=?`
		: `SELECT s.credits,s.source_name AS source,s.receipt FROM ${schema}.db3_credit_spends s
			JOIN ${schema}.db3_credit_wallets w ON w.id=s.wallet_id WHERE w.wallet=?`, [wallet]);
	return debits.map(debit => ({ ...debit, credits: Number(debit.credits), receipt: String(debit.receipt) }));
}

/** Exercises the shared account policy during failover, tool continuations and worker execution. */
async function verifyAccountAllowance(edition, env, directory, schema, origin, cookie, run) {
	const first = await creditNote(edition, env, directory, origin, cookie);
	const second = await creditNote(edition, env, directory, origin, cookie);
	const wallet = await ownerCreditWallet(edition, env, directory, origin, cookie, 'notes-ai');
	const { cookie: other } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Other account', email: 'other-account-allowance@example.test', password: 'fixture-password-123',
	} });
	const otherWallet = await ownerCreditWallet(edition, env, directory, origin, other, 'notes-ai');
	await otherWallet({ op: 'grant', key: 'other-account-fund', source: 'fixture', credits: 1 });
	const post = { method: 'POST', cookie };
	const question = { ...post, body: { message: fixture.agent.message } };
	const summaryPath = note => `/api/notes/${note.id}/summarise`;
	const denied = 'ai_allowance_exceeded';
	const empty = { available: 0, extra: 0, held: 0, owed: 0 };
	run.models = undefined;
	run.calls.length = 0;
	assert.equal((await request(origin, summaryPath(first), 429, post)).data.code, denied);
	assert.equal((await request(origin, second.path, 429, question)).data.code, denied);
	await request(origin, summaryPath(first), 400, { ...post, body: { saveAiResponse: false } });
	assert.deepEqual(run.calls, []);

	/** Waits for the first provider to reach its controlled barrier and releases it during cleanup. */
	async function pausedProvider(mode, operation, inspect) {
		run.current = mode;
		run.calls.length = 0;
		run.creditReached = Promise.withResolvers();
		run.creditRelease = Promise.withResolvers();
		const active = operation();
		try {
			await bounded(Promise.race([
				run.creditReached.promise,
				active.then(() => { throw new Error('No admitted provider call reached the allowance barrier.'); }),
			]), 15_000, mode);
			await inspect();
		} finally {
			run.creditRelease.resolve();
			await active.catch(error => {
				assert.ifError(run.error);
				throw error;
			});
		}
		assert.ifError(run.error);
		return active;
	}

	await wallet({ op: 'grant', key: 'first-account-allowance', source: 'fixture', credits: 1 });
	const peerPort = String(await availablePort());
	const peerOrigin = `http://127.0.0.1:${peerPort}`;
	const stopPeer = await start({ ...edition, env: {
		...env, APP_ORIGIN: peerOrigin, PORT: peerPort, DB3_DEMO_PORT: peerPort,
		DB3_DEMO_DATA_ROOT: resolve(directory, 'allowance-peer'),
	} });
	let summary;
	try {
		({ data: summary } = await pausedProvider('accountSummary', () => request(origin, summaryPath(first), 200, post), async () => {
			assert.deepEqual(await wallet({ op: 'balance' }), empty);
			const { data } = await request(peerOrigin, summaryPath(second), 429, { ...post, body: { format: 'structured' } });
			assert.equal(data.code, denied, data.message);
			assert.deepEqual(run.calls, ['openai']);
		}));
	} finally {
		assert.equal((await stopPeer()).code, 0);
	}
	assert.equal(summary.text, fixture.plain.reply);
	assert.deepEqual(run.calls, ['openai', 'openrouter']);
	const receipt = { credits: 1, source: 'notes-ai', receipt: 'ai-request:' + summary.aiRequestId };
	assert.deepEqual(await walletDebits(edition, schema, 'notes-ai'), [receipt]);

	await wallet({ op: 'grant', key: 'agent-account-allowance', source: 'fixture', credits: 1 });
	const { data: queued } = await request(origin, second.path + '/queue', 202, { ...question, idempotencyKey: 'pending-account-allowance' });
	const { data: finished } = await pausedProvider('accountAgent', () => request(origin, first.path, 200, question), async () => {
		await wallet({ op: 'spend', key: 'use-remaining-account-credit', source: 'fixture', credits: 1 });
	});
	assert.equal(finished.text, fixture.agent.reply);
	assert.deepEqual(run.calls, ['openai', 'openai']);
	await work(edition, env, run);
	const saved = `${second.path}/${queued.conversationId}/runs/${queued.requestId}`;
	const { data: failed } = await request(origin, saved, 200, { cookie });
	assert.equal(failed.status, 'failed');
	assert.equal(failed.error?.code, denied);
	assert.deepEqual(run.calls, ['openai', 'openai']);
	assert.deepEqual((await walletDebits(edition, schema, 'notes-ai')).filter(row => row.source === 'notes-ai'), [receipt]);
	assert.deepEqual(await wallet({ op: 'balance' }), empty);
	assert.equal((await otherWallet({ op: 'balance' })).available, 1);
	console.log(edition.name + ' verified owner-wide AI allowance, one charge across provider failover, and a fresh check in the worker');
}

/** Creates a synthetic paid invoice whose verified dispute can place this account on hold. */
async function simulatedDispute(edition, env, directory, origin, cookie) {
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const invoke = notesConsole(edition, { ...env, DB3_NOTES_INVOICE_SIMULATION: '1' });
	const providerId = 'in_notes_' + user.id;
	/** Applies a synthetic payment input only through the Notes invoice console. */
	const invoice = input => applyInvoiceCommand(invoke, directory, { owner: user.id, at: '2026-12-01T10:00:00Z', ...input });
	await invoice({ action: 'configure', savedCard: true });
	await invoke('notes:usage:record', user.id, 'meter-hold:' + user.id, 'export.use', '1', '2026-11-10T00:00:00Z');
	const close = await invoice({ action: 'close', start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z',
		payment: { status: 'paid', providerId } });
	assert.equal(close.invoiced, 1);
	assert.equal(close.calls[0].customerId, 'notes:' + user.id);
	/** Applies the dispute while the selected application operation is in flight. */
	return () => invoice({ action: 'adjust', providerId, adjustment: 'disputed' });
}

/** Refuses a new priced summary and a queued provider call for a held account with credits still available. */
async function verifyHeldAccountAllowance(edition, env, directory, origin, run) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Held account allowance', email: 'held-allowance@example.test', password: 'fixture-password-123',
	} });
	const note = await creditNote(edition, env, directory, origin, cookie);
	const wallet = await ownerCreditWallet(edition, env, directory, origin, cookie, 'notes-ai');
	await wallet({ op: 'grant', key: 'held-account-fund', source: 'fixture', credits: 3 });
	const dispute = await simulatedDispute(edition, env, directory, origin, cookie);
	const input = { method: 'POST', cookie, body: { message: fixture.agent.message } };
	const { data: queued } = await request(origin, note.path + '/queue', 202, { ...input, idempotencyKey: 'queued-before-account-hold' });
	await dispute();
	run.current = 'plain';
	run.calls.length = 0;
	const summary = await request(origin, `/api/notes/${note.id}/summarise`, 429, { method: 'POST', cookie });
	assert.equal(summary.data.code, 'ai_allowance_exceeded');
	assert.equal((await request(origin, note.path, 429, input)).data.code, 'ai_allowance_exceeded');
	await work(edition, env, run);
	const { data: failed } = await request(origin, `${note.path}/${queued.conversationId}/runs/${queued.requestId}`, 200, { cookie });
	assert.equal(failed.status, 'failed');
	assert.equal(failed.error?.code, 'ai_allowance_exceeded');
	assert.deepEqual(await wallet({ op: 'balance' }), { available: 3, extra: 3, held: 0, owed: 0 });
	assert.deepEqual(run.calls, []);
	assert.ifError(run.error);
	console.log(edition.name + ' kept a billing-held account’s funded summaries and queued turns away from the provider');
}

/** Settles the tool's paid generation exactly once as part of a direct or queued parent. */
async function verifyNestedCredits(edition, env, directory, schema, origin, cookie, run) {
	const { cookie: outsider } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Other notes owner', email: 'nested-credit-outsider@example.test', password: 'fixture-password-123',
	} });
	const { reply, summary, usage, knownCostUSD, credits } = fixture.nestedCredits;
	const input = { method: 'POST', cookie, body: { message: 'Please summarise this saved note using the summary tool.' } };
	for (const queued of [false, true]) {
		const { id, wallet, path } = await creditNote(edition, env, directory, origin, cookie);
		await wallet({ op: 'grant', key: queued ? 'nested-queued-fund' : 'nested-direct-fund', source: 'fixture', credits: 100 });
		run.current = 'creditNested';
		run.calls.length = 0;
		const { data: receipt } = await request(origin, queued ? path + '/queue' : path, queued ? 202 : 200,
			queued ? { ...input, idempotencyKey: 'nested-credit-run' } : input);
		const runPath = `${path}/${receipt.conversationId}/runs/${receipt.requestId}`;
		if (queued) {
			await work(edition, env, run);
			assert.equal((await request(origin, runPath, 200, { cookie })).data.text, reply);
		} else {
			assert.equal(receipt.text, reply);
			assert.equal(receipt.creditCost, credits);
		}
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openai', 'openai', 'openai']);
		const { data: measured } = await request(origin, runPath + '/usage', 200, { cookie });
		await request(origin, runPath + '/usage', 404, { cookie: outsider });
		assert.equal(measured.providerRequestCount, 3);
		assert.equal(measured.inputTokens, usage.input_tokens + 2 * fixture.completedUsage.input_tokens);
		assert.equal(measured.outputTokens, usage.output_tokens + 2 * fixture.completedUsage.output_tokens);
		assert.equal(measured.knownCostUSD, knownCostUSD);
		assert.equal(measured.completeCostUSD, knownCostUSD);
		const { data: { conversations } } = await request(origin, `/api/notes/${id}/summaries`, 200, { cookie });
		assert.equal(conversations.length, 1);
		const history = await request(origin, `/api/notes/${id}/summaries/${conversations[0].id}`, 200, { cookie });
		assert.deepEqual(history.data.messages.at(-1), { role: 'assistant', text: summary });
		assert.deepEqual(await wallet({ op: 'balance' }), { available: 100 - credits, extra: 100 - credits, held: 0, owed: 0 });
		assert.deepEqual(await noteDebits(edition, schema, id),
			[{ credits, source: 'NoteAssistant', receipt: 'ai-run:' + receipt.requestId }]);
	}
	console.log(edition.name + ' charged the paid summary tool to the foreground and background parent receipts');
}

/** Verifies that only the trusted handoff skips prepaid admission and holds, and both modes still record debt. */
async function verifyHandoffCredits(edition, env, directory, schema, origin, cookie, run) {
	const { id, wallet, path } = await creditNote(edition, env, directory, origin, cookie);
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const { cookie: outsider } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Another note operator', email: 'handoff-outsider@example.test', password: 'fixture-password-123',
	} });
	const { data: { user: other } } = await request(origin, '/api/me', 200, { cookie: outsider });
	/** Runs the existing app's operator entry point without starting a listener. */
	async function invoke(...args) {
		const { stdout } = await runFile(edition.command, [...edition.prefix, 'notes:handoff', ...args], {
			cwd: edition.cwd, env, timeout: 30_000, killSignal: 'SIGKILL',
		});
		return JSON.parse(stdout);
	}
	/** Observes the real transport while it is paused, before the handoff can settle. */
	async function withoutHold(operation, expectedDebt) {
		run.current = 'creditHandoff';
		run.calls.length = 0;
		run.creditReached = Promise.withResolvers();
		run.creditRelease = Promise.withResolvers();
		const outcome = operation();
		try {
			await bounded(Promise.race([
				run.creditReached.promise,
				outcome.then(() => { assert.ifError(run.error); throw new Error('Handoff ended before its provider call.'); }),
			]), 15_000, 'Handoff provider call');
			assert.deepEqual(await wallet({ op: 'balance' }), { available: 0 - expectedDebt, extra: 0, held: 0, owed: expectedDebt });
		} finally {
			run.creditRelease.resolve();
			await outcome.catch(error => {
				assert.ifError(run.error);
				throw error;
			});
		}
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openai']);
		return outcome;
	}
	run.calls.length = 0;
	await assert.rejects(invoke(other.id, id), error => error.code === 1);
	const ordinary = { method: 'POST', cookie, body: { message: 'Please finish the handoff.' } };
	assert.equal((await request(origin, path, 402, ordinary)).data.code, 'ai_credits_exhausted');
	assert.deepEqual(run.calls, []);
	const { credits, reply } = fixture.creditHandoff;
	const direct = await withoutHold(() => invoke(user.id, id), 0);
	assert.equal(direct.text, reply);
	assert.equal(direct.creditCost, credits);
	assert.deepEqual(await wallet({ op: 'balance' }), { available: -credits, extra: 0, held: 0, owed: credits });
	const key = 'handoff-once';
	const queued = await invoke(user.id, id, key);
	assert.ok(queued.jobId);
	await withoutHold(() => work(edition, env, run), credits);
	assert.deepEqual(await invoke(user.id, id, key), queued);
	await work(edition, env, run);
	assert.deepEqual(run.calls, ['openai']);
	const table = { TypeScript: 'ai_requests', Go: 'db3_go_ai_requests', Rust: 'db3_ai_requests' }[edition.name];
	const [rows] = await admin.query(`SELECT id, status FROM ${schema}.${table} WHERE id IN (?, ?)`, [direct.requestId, queued.requestId]);
	assert.equal(rows.length, 2);
	assert.ok(rows.every(row => row.status === 'completed'));
	const debits = await noteDebits(edition, schema, id);
	assert.deepEqual(debits.sort((left, right) => left.receipt.localeCompare(right.receipt)),
		[direct, queued].map(result => ({ credits, source: 'NoteHandoff', receipt: 'ai-run:' + result.requestId })).sort((left, right) => left.receipt.localeCompare(right.receipt)));
	assert.equal((await request(origin, path + '/queue', 402, ordinary)).data.code, 'ai_credits_exhausted');
	assert.deepEqual(await wallet({ op: 'balance' }), { available: -2 * credits, extra: 0, held: 0, owed: 2 * credits });
	await wallet({ op: 'grant', key: 'pay-handoff-debt', source: 'fixture', credits: 2 * credits + 1 });
	assert.deepEqual(await wallet({ op: 'balance' }), { available: 1, extra: 1, held: 0, owed: 0 });
	console.log(edition.name + ' completed trusted handoffs without holds and settled each saved charge as debt exactly once');
}

/** Reads the root's approved metadata and the number of saved assistant messages. */
async function handoffApproval(edition, schema, receipt) {
	const { query, assistants } = {
		TypeScript: {
			query: `SELECT status, JSON_QUERY(response,'$.outputMetadata') AS metadata FROM ${schema}.ai_requests WHERE id=?`,
			assistants: `SELECT COUNT(*) AS total FROM ${schema}.ai_messages WHERE conversation_id=? AND role='assistant'`,
		},
		Go: {
			query: `SELECT r.status, COALESCE(r.output_metadata, JSON_QUERY(q.finalized_result,'$.outputMetadata')) AS metadata
				FROM ${schema}.db3_go_ai_requests r LEFT JOIN ${schema}.db3_go_ai_queued_runs q ON q.request_id=r.id WHERE r.id=?`,
			assistants: `SELECT COUNT(*) AS total FROM ${schema}.db3_go_ai_messages WHERE conversation_id=? AND JSON_VALUE(item,'$.Role')='assistant'`,
		},
		Rust: {
			query: `SELECT r.status, COALESCE(JSON_QUERY(r.response,'$.outputMetadata'), JSON_QUERY(q.result,'$.outputMetadata')) AS metadata
				FROM ${schema}.db3_ai_requests r LEFT JOIN ${schema}.db3_ai_queued_runs q ON q.id=r.id WHERE r.id=?`,
			assistants: `SELECT COUNT(*) AS total FROM ${schema}.db3_ai_messages WHERE conversation_id=? AND JSON_VALUE(item,'$.role')='assistant'`,
		},
	}[edition];
	const [[row]] = await admin.query(query, [receipt.requestId]);
	const [[{ total }]] = await admin.query(assistants, [receipt.conversationId]);
	const metadata = typeof row.metadata === 'string' || Buffer.isBuffer(row.metadata) ? JSON.parse(row.metadata) : row.metadata;
	return { status: row.status, metadata, assistants: Number(total) };
}

/** Exercises worker preparation, live approval and a retry after application metadata is durable. */
async function verifyOutputApproval(edition, env, directory, schema, origin, cookie, run) {
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const command = notesConsole(edition, env);
	/** Starts the real Notes handoff command in the selected edition. */
	const invoke = (note, ...arguments_) => command('notes:handoff', user.id, note, ...arguments_);
	/** Changes the fixture note through its normal authenticated route while the call is pending. */
	async function atProvider(operation, change) {
		run.current = 'creditHandoff';
		run.calls.length = 0;
		run.creditReached = Promise.withResolvers();
		run.creditRelease = Promise.withResolvers();
		const outcome = operation();
		try {
			await bounded(Promise.race([
				run.creditReached.promise,
				outcome.then(() => { assert.fail('Handoff ended before the provider received it'); }),
			]), 15_000, 'Handoff provider call');
			await change();
		} finally {
			run.creditRelease.resolve();
			await outcome.catch(error => {
				assert.ifError(run.error);
				throw error;
			});
		}
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openai']);
		return outcome;
	}
	/** Edits the source title while keeping its owner and original prompt body. */
	const rename = (id, title) => request(origin, '/api/notes/' + id, 200, { cookie, method: 'PATCH', body: { title } });
	/** Removes the fixture's owned source and leaves its separate provider audit intact. */
	const remove = id => request(origin, '/api/notes/' + id, 200, { cookie, method: 'DELETE' });
	const direct = await creditNote(edition, env, directory, origin, cookie);
	const directTitle = 'Title at direct output approval';
	const accepted = await atProvider(() => invoke(direct.id), () => rename(direct.id, directTitle));
	assert.equal(accepted.text, fixture.creditHandoff.reply);
	assert.deepEqual(await handoffApproval(edition.name, schema, accepted), {
		status: 'completed', metadata: { noteId: direct.id, title: directTitle }, assistants: 1,
	});

	const removed = await creditNote(edition, env, directory, origin, cookie);
	const refusedBeforeCall = await invoke(removed.id, 'removed-before-work');
	await remove(removed.id);
	run.current = 'previewLive';
	run.calls.length = 0;
	await work(edition, env, run);
	assert.deepEqual(run.calls, []);
	assert.deepEqual(await handoffApproval(edition.name, schema, refusedBeforeCall), { status: 'failed', metadata: null, assistants: 0 });

	const revoked = await creditNote(edition, env, directory, origin, cookie);
	const refused = await invoke(revoked.id, 'removed-during-provider-call');
	await atProvider(() => work(edition, env, run), () => remove(revoked.id));
	assert.deepEqual(await handoffApproval(edition.name, schema, refused), { status: 'failed', metadata: null, assistants: 0 });
	const billed = (await attempts(edition.name, schema, refused.requestId)).filter(row => Number(row.tokens) > 0);
	assert.equal(billed.length, 1);
	assert.equal(billed[0].provider, 'openai');

	const retry = await creditNote(edition, env, directory, origin, cookie);
	const queued = await invoke(retry.id, 'settle-approved-output');
	const approvedTitle = 'Title at queued output approval';
	/** Runs the first delivery with a fault after the approval checkpoint. */
	const firstDelivery = () => atProvider(() => work(edition, env, run), () => rename(retry.id, approvedTitle));
	if (edition.name === 'TypeScript') {
		const trigger = schema + '.pause_handoff_completion';
		await admin.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${schema}.ai_requests FOR EACH ROW
			BEGIN IF NEW.operation='agents.run.queue' AND NEW.status='completed' THEN
			SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic completion write failure'; END IF; END`);
		try {
			await firstDelivery();
		} finally {
			await admin.query(`DROP TRIGGER ${trigger}`);
		}
	} else {
		await pauseCreditDebit(schema, firstDelivery);
	}
	const metadata = { noteId: retry.id, title: approvedTitle };
	const checkpoint = await handoffApproval(edition.name, schema, queued);
	assert.notEqual(checkpoint.status, 'completed');
	assert.deepEqual(checkpoint.metadata, metadata);
	await rename(retry.id, 'Title changed after provider finalization');
	const retryNow = {
		TypeScript: `UPDATE ${schema}.jobs SET available_at=0 WHERE id=?`,
		Go: `UPDATE ${schema}.db3_go_jobs SET available_at=UTC_TIMESTAMP(6) WHERE id=?`,
		Rust: `UPDATE ${schema}.db3_queue_jobs SET available_at_ms=0 WHERE id=?`,
	}[edition.name];
	const [woken] = await admin.query(retryNow, [queued.jobId]);
	assert.equal(woken.affectedRows, 1);
	await work(edition, env, run);
	assert.ifError(run.error);
	assert.deepEqual(run.calls, ['openai']);
	assert.deepEqual(await handoffApproval(edition.name, schema, queued), { status: 'completed', metadata, assistants: 1 });
	assert.deepEqual(await noteDebits(edition, schema, retry.id), [
		{ credits: fixture.creditHandoff.credits, source: 'NoteHandoff', receipt: 'ai-run:' + queued.requestId },
	]);
	console.log(edition.name + ' verified handoff preparation, output approval, refusal and settlement-only recovery');
}

/** Projects the equivalent instructions, input and tool schemas across supported provider input formats. */
function handoffRequest(body) {
	const messages = body.input ?? body.messages;
	assert.ok(Array.isArray(messages));
	const user = messages.find(message => message.role === 'user')?.content;
	const text = Array.isArray(user) ? user.find(part => part.type === 'input_text' || part.type === 'text')?.text : user;
	const instructions = body.instructions ?? messages.find(message => message.role === 'system')?.content;
	return {
		model: body.model,
		instructions,
		note: JSON.parse(text),
		maxOutputTokens: body.max_output_tokens ?? body.max_tokens,
		tools: (body.tools ?? []).map(tool => {
			const { name, description, parameters } = tool.function ?? tool;
			return { name, description, parameters };
		}),
	};
}

/** Normalizes the two wire protocols while retaining message order and the exact rendered image. */
function handoffModelRequest(body) {
	const messages = body.input ?? body.messages;
	assert.ok(Array.isArray(messages));
	const remaining = [...messages];
	const instructions = body.instructions ?? remaining.shift()?.content;
	assert.match(instructions, /^Prepare a brief handoff/);
	assert.equal(remaining.length, 2);
	assert.deepEqual([remaining[0].role, remaining[0].content], ['system', 'Use the private note image as supporting evidence for the handoff.']);
	assert.equal(remaining[1].role, 'user');
	const [label, image, note, ...extra] = remaining[1].content;
	assert.deepEqual(extra, []);
	assert.ok(['text', 'input_text'].includes(label.type));
	assert.equal(label.text, 'Private image attached to this note.');
	assert.ok(['image_url', 'input_image'].includes(image.type));
	const privateImage = typeof image.image_url === 'string' ? image.image_url : image.image_url.url;
	assert.match(privateImage, /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/);
	assert.ok(['text', 'input_text'].includes(note.type));
	return { instructions, model: body.model, note: JSON.parse(note.text), privateImage };
}

/** Runs the owned image preview, foreground request and replacement worker through real Notes entry points. */
async function verifyHandoffModelInput(edition, env, schema, origin, cookie, note, wrongNote, run) {
	const parsed = JSON.parse(await readFile(new URL('fixtures/notes-image-variants-v1.json', import.meta.url), 'utf8'));
	const uploaded = await fetch(`${origin}/api/notes/${note}/attachments`, {
		method: 'POST',
		headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'image/png', 'X-Filename': 'private-handoff.png' },
		body: Buffer.from(parsed.png, 'base64'),
		signal: AbortSignal.timeout(10_000),
	});
	assert.equal(uploaded.status, 201, await uploaded.clone().text());
	const { attachment } = await uploaded.json();
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const { cookie: outsiderCookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Image preview outsider', email: 'image-preview-outsider@example.test', password: 'fixture-password-123',
	} });
	const { data: { user: outsider } } = await request(origin, '/api/me', 200, { cookie: outsiderCookie });
	const flag = '--image=' + attachment.id;
	const invoke = notesConsole(edition, env);
	await assert.rejects(invoke('notes:handoff-preview', outsider.id, note, flag), error => error.code === 1);
	await assert.rejects(invoke('notes:handoff-preview', user.id, wrongNote, flag), error => error.code === 1);
	const prefix = { TypeScript: 'ai_', Go: 'db3_go_ai_', Rust: 'db3_ai_' }[edition.name];
	const [[before]] = await admin.query(`SELECT COUNT(*) AS requests FROM ${schema}.${prefix}requests`);
	const preview = await invoke('notes:handoff-preview', user.id, note, flag);
	const [[after]] = await admin.query(`SELECT COUNT(*) AS requests FROM ${schema}.${prefix}requests`);
	assert.deepEqual(after, before, 'Building a preview must leave no provider request.');
	assert.deepEqual(run.calls, []);
	const normalized = handoffModelRequest(preview);
	assert.deepEqual(normalized.note, { title: fixture.plain.title, body: fixture.plain.body });
	assert.ok(!JSON.stringify(preview).includes(attachment.id), 'The provider sees image bytes without a private storage identifier.');
	run.current = 'modelInput';
	run.modelInputs = [];
	const direct = await invoke('notes:handoff', user.id, note, flag);
	assert.ifError(run.error);
	assert.equal(direct.text, fixture.creditHandoff.reply);
	assert.deepEqual(run.modelInputs, [normalized]);

	const queued = await invoke('notes:handoff', user.id, note, 'prepared-image-retry', flag);
	run.inputAdmitted = Promise.withResolvers();
	let stopWorker;
	try {
		stopWorker = await start({ ...edition, name: edition.name + ' input checkpoint worker', args: edition.worker, env,
			ready: run.inputAdmitted.promise }, 20_000);
		assert.ifError(run.error);
		assert.deepEqual(run.modelInputs, [normalized, normalized]);
		assert.equal((await stopWorker('SIGKILL')).signal, 'SIGKILL');
		stopWorker = undefined;
	} finally {
		try { await stopWorker?.('SIGKILL'); } finally {
			run.inputAdmitted = undefined;
			run.suspendedReply?.destroy();
		}
	}
	await expireMixedDelivery(edition, schema, queued.jobId);
	const newTitle = 'Title revised after the worker checkpoint';
	await request(origin, `/api/notes/${note}`, 200, { method: 'PATCH', cookie, body: { title: newTitle } });
	await work(edition, env, run);
	assert.ifError(run.error);
	assert.deepEqual(run.modelInputs, [normalized, normalized, normalized]);
	assert.deepEqual(await handoffApproval(edition.name, schema, queued), {
		status: 'completed', metadata: { noteId: note, title: newTitle }, assistants: 1,
	});
	if (edition.name !== 'Go') {
		const parent = edition.name === 'TypeScript' ? 'parent_ai_request_id' : 'parent_request_id';
		const payload = edition.name === 'TypeScript' ? 'request' : 'input';
		const [rows] = await admin.query(`SELECT CAST(${payload} AS CHAR) AS saved FROM ${schema}.${prefix}requests WHERE id IN (?,?) OR ${parent} IN (?,?)`,
			[direct.requestId, queued.requestId, direct.requestId, queued.requestId]);
		assert.ok(rows.length >= 2);
		assert.ok(rows.every(({ saved }) => !saved.includes('data:image/')), 'The request audit must not hold inline image bytes.');
	}
	const display = edition.name === 'TypeScript' ? "CONCAT_WS(' ',content,content_json)" : 'CAST(item AS CHAR)';
	const [messages] = await admin.query(`SELECT ${display} AS saved FROM ${schema}.${prefix}messages WHERE conversation_id IN (?,?)`, [direct.conversationId, queued.conversationId]);
	assert.ok(messages.length >= 4);
	assert.ok(messages.every(({ saved }) => !saved.includes('data:image/')), 'The saved transcript must not hold inline image bytes.');
	console.log(edition.name + ' used ordered application input in preview, foreground and a replacement worker.');
}

/** Compares an owned read-only preview with the actual provider request and checks durable side effects. */
async function verifyRequestPreview(edition, env, directory, schema, origin, cookie, note, run) {
	const { data: { user } } = await request(origin, '/api/me', 200, { cookie });
	const { cookie: outsiderCookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Another preview operator', email: 'request-preview-outsider@example.test', password: 'fixture-password-123',
	} });
	const { data: { user: outsider } } = await request(origin, '/api/me', 200, { cookie: outsiderCookie });
	const invoke = notesConsole(edition, env);
	const wallet = await noteCreditWallet(edition, env, directory, origin, cookie, note);
	const balance = await wallet({ op: 'balance' });
	const prefix = { TypeScript: 'ai_', Go: 'db3_go_ai_', Rust: 'db3_ai_' }[edition.name];
	/** Counts persisted records in the freshly migrated case schema. */
	async function counts() {
		const [rows] = await admin.query(`SELECT
			(SELECT COUNT(*) FROM ${schema}.${prefix}conversations) AS conversations,
			(SELECT COUNT(*) FROM ${schema}.${prefix}requests) AS requests,
			(SELECT COUNT(*) FROM ${schema}.${prefix}messages) AS messages`);
		return rows[0];
	}
	const before = await counts();
	await assert.rejects(invoke('notes:handoff-preview', outsider.id, note), error => error.code === 1);
	const preview = await invoke('notes:handoff-preview', user.id, note);
	assert.equal(preview.stream, true);
	assert.deepEqual(await invoke('notes:handoff-preview', user.id, note), preview);
	assert.deepEqual(run.calls, []);
	assert.deepEqual(await counts(), before);
	assert.deepEqual(await wallet({ op: 'balance' }), balance);
	assert.ok(!JSON.stringify(preview).includes('failover-test-openai'));
	const normalized = handoffRequest(preview);
	assert.equal(normalized.model, fixture.modelByProvider.openai);
	assert.match(normalized.instructions, /^Prepare a brief handoff/);
	assert.deepEqual(normalized.note, { title: fixture.plain.title, body: fixture.plain.body });
	assert.equal(normalized.maxOutputTokens, fixture.creditHandoff.outputTokens);
	assert.deepEqual(normalized.tools.map(tool => tool.name), ['notify_user']);
	assert.deepEqual(normalized.tools[0].parameters.required, ['note', 'needs_input', 'urgency']);
	run.current = 'previewLive';
	const answer = await invoke('notes:handoff', user.id, note);
	assert.ifError(run.error);
	assert.equal(answer.text, fixture.creditHandoff.reply);
	assert.deepEqual(run.calls, ['openai']);
	assert.deepEqual(handoffRequest(run.liveRequest), normalized);
	const after = await counts();
	assert.ok(after.requests > before.requests && after.messages > before.messages);
	console.log(edition.name + ' previewed an owned Notes request without sending or saving it.');
}

/** Verifies foreground admission, provider limits and settlement through the ordinary HTTP path. */
async function verifyDirectCredits(edition, env, directory, schema, origin, cookie, run) {
	const input = { method: 'POST', cookie, body: { message: fixture.agent.message } };
	const direct = await creditNote(edition, env, directory, origin, cookie);
	run.calls.length = 0;
	assert.equal((await request(origin, direct.path, 402, input)).data.code, 'ai_credits_exhausted');
	assert.deepEqual((await request(origin, direct.path, 200, { cookie })).data.conversations, []);
	assert.deepEqual(run.calls, []);
	await direct.wallet({ op: 'grant', key: 'direct-last-credit', source: 'fixture', credits: 1 });
	run.current = 'creditRace';
	run.creditReached = Promise.withResolvers();
	run.creditRelease = Promise.withResolvers();
	const answer = request(origin, direct.path, 200, input);
	let saved;
	try {
		await bounded(Promise.race([
			run.creditReached.promise,
			answer.then(() => { assert.ifError(run.error); throw new Error('The direct call ended before holding the credit.'); }),
		]), 8_000, 'Direct provider credit hold');
		assert.deepEqual(await direct.wallet({ op: 'balance' }), { available: 0, extra: 1, held: 1, owed: 0 });
		assert.equal((await request(origin, direct.path + '/queue', 402, input)).data.code, 'ai_credits_exhausted');
	} finally {
		run.creditRelease.resolve();
		saved = (await answer).data;
	}
	assert.equal(saved.text, fixture.agent.reply);
	assert.equal(saved.creditCost, 1);
	assert.deepEqual(await direct.wallet({ op: 'balance' }), { available: 0, extra: 0, held: 0, owed: 0 });
	assert.deepEqual(run.calls, ['openai']);

	run.current = 'creditCap';
	run.calls.length = 0;
	const capped = await creditNote(edition, env, directory, origin, cookie);
	await capped.wallet({ op: 'grant', key: 'direct-capped', source: 'fixture', credits: 2 });
	assert.equal((await request(origin, capped.path, 429, input)).data.code, 'ai_allowance_exceeded');
	assert.deepEqual(await capped.wallet({ op: 'balance' }), { available: 1, extra: 1, held: 0, owed: 0 });
	assert.deepEqual(run.calls, ['openai']);

	run.current = 'creditDirect';
	run.calls.length = 0;
	const interrupted = await creditNote(edition, env, directory, origin, cookie);
	await interrupted.wallet({ op: 'grant', key: 'direct-settlement-fault', source: 'fixture', credits: 2 });
	const table = edition.name === 'TypeScript' ? 'billing_credit_spends' : 'db3_credit_spends';
	const { data: finished } = await pauseCreditDebit(schema, () => request(origin, interrupted.path, 200, input), table);
	assert.equal(finished.text, fixture.agent.reply);
	assert.equal(finished.creditCost, undefined);
	assert.deepEqual(await interrupted.wallet({ op: 'balance' }), { available: 1, extra: 2, held: 1, owed: 0 });
	const savedPath = `${interrupted.path}/${finished.conversationId}/runs/${finished.requestId}`;
	const { data: usage } = await request(origin, savedPath + '/usage', 200, { cookie });
	const recover = { op: 'settle', key: 'ai-run:' + finished.requestId, source: 'NoteAssistant', costMinor: usage.knownCostUSD * 100 };
	assert.equal((await interrupted.wallet(recover)).spent, 1);
	assert.equal((await interrupted.wallet(recover)).spent, 0);
	assert.deepEqual(run.calls, ['openai']);
	assert.ifError(run.error);
	console.log(edition.name + ' verified direct agent admission, shared holds, whole credits and recoverable settlement evidence');
}

/** Checks that ordinary agent admission stops during a hold while a dispatched call settles its saved cost. */
async function verifyHeldAgentCredits(edition, env, directory, origin, run) {
	const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
		name: 'Held agent credits', email: 'held-agent@example.test', password: 'fixture-password-123',
	} });
	const running = await creditNote(edition, env, directory, origin, cookie);
	const blocked = await creditNote(edition, env, directory, origin, cookie);
	await running.wallet({ op: 'grant', key: 'held-running-note-fund', source: 'fixture', credits: 5 });
	await blocked.wallet({ op: 'grant', key: 'held-blocked-note-fund', source: 'fixture', credits: 5 });
	const dispute = await simulatedDispute(edition, env, directory, origin, cookie);
	const input = { method: 'POST', cookie, body: { message: fixture.agent.message } };
	run.current = 'creditRace';
	run.calls.length = 0;
	run.creditReached = Promise.withResolvers();
	run.creditRelease = Promise.withResolvers();
	const result = request(origin, running.path, 200, input);
	try {
		await bounded(Promise.race([
			run.creditReached.promise,
			result.then(() => { throw new Error('The admitted call ended before the billing hold.'); }),
		]), 15_000, 'Admitted call before a billing hold');
		assert.deepEqual(await running.wallet({ op: 'balance' }), { available: 4, extra: 5, held: 1, owed: 0 });
		await dispute();
		assert.deepEqual(await blocked.wallet({ op: 'can-start' }), { allowed: false });
	} finally {
		run.creditRelease.resolve();
		await result;
	}
	assert.equal((await result).data.creditCost, 1);
	assert.equal((await request(origin, blocked.path, 402, input)).data.code, 'ai_credits_exhausted');
	assert.equal((await request(origin, blocked.path + '/queue', 402, input)).data.code, 'ai_credits_exhausted');
	assert.deepEqual(await running.wallet({ op: 'balance' }), { available: 4, extra: 4, held: 0, owed: 0 });
	assert.deepEqual(await blocked.wallet({ op: 'balance' }), { available: 5, extra: 5, held: 0, owed: 0 });
	assert.deepEqual(run.calls, ['openai']);
	assert.ifError(run.error);
	console.log(edition.name + ' blocked new paid turns and settled the already-dispatched call after the billing hold');
}

/** Verifies direct quote refusal, failed provider settlement and Stop after a metered tool turn. */
async function verifyDirectTerminalCredits(edition, env, directory, origin, cookie, run) {
	const input = { method: 'POST', cookie, body: { message: fixture.agent.message } };
	run.current = 'creditFailure';
	run.calls.length = 0;
	const insufficient = await creditNote(edition, env, directory, origin, cookie);
	await insufficient.wallet({ op: 'grant', key: 'direct-insufficient-quote', source: 'fixture', credits: 1 });
	assert.equal((await request(origin, insufficient.path, 402, input)).data.code, 'credits_exhausted');
	assert.deepEqual(await insufficient.wallet({ op: 'balance' }), { available: 1, extra: 1, held: 0, owed: 0 });
	assert.deepEqual(run.calls, []);

	const failed = await creditNote(edition, env, directory, origin, cookie);
	await failed.wallet({ op: 'grant', key: 'direct-context-failure', source: 'fixture', credits: 100 });
	assert.equal((await request(origin, failed.path, 502, input)).data.code, 'context_length_exceeded');
	assert.deepEqual(await failed.wallet({ op: 'balance' }), { available: 99, extra: 99, held: 0, owed: 0 });
	assert.deepEqual(run.calls, ['openai', 'openai']);

	const paid = await creditNote(edition, env, directory, origin, cookie);
	await paid.wallet({ op: 'grant', key: 'direct-owner-stop', source: 'fixture', credits: 100 });
	run.current = 'creditStop';
	run.calls.length = 0;
	run.creditReached = Promise.withResolvers();
	run.creditRelease = Promise.withResolvers();
	const turn = request(origin, paid.path, 502, input);
	let conversation;
	try {
		await bounded(Promise.race([
			run.creditReached.promise,
			turn.then(() => { assert.ifError(run.error); throw new Error('The direct turn ended before its tool follow-up.'); }),
		]), 8_000, 'Direct agent tool follow-up');
		const { data } = await request(origin, paid.path, 200, { cookie });
		assert.equal(data.conversations.length, 1);
		conversation = paid.path + '/' + data.conversations[0].id;
		await request(origin, conversation + '/stop', 204, { method: 'POST', cookie });
	} finally {
		run.creditRelease.resolve();
		await turn;
	}
	const snapshot = await readNotesConversationSnapshot(origin, cookie, conversation);
	assert.equal(snapshot.run.status, 'cancelled');
	assert.deepEqual(await paid.wallet({ op: 'balance' }), { available: 99, extra: 99, held: 0, owed: 0 });
	assert.deepEqual(run.calls, ['openai', 'openai']);
	assert.ifError(run.error);
	console.log(edition.name + ' verified direct quote refusal, billed partial failure and settled Stop');
}

/** Exercises paid terminal turns and recovers their worker delivery without calling the provider again. */
async function verifyTerminalCredits(edition, env, directory, schema, origin, cookie, run) {
	const native = edition.name !== 'TypeScript';
	run.models = { openai: fixture.creditBudget.model };
	/** Funds a separate private note and enqueues its first durable turn. */
	async function enqueue(key) {
		run.calls.length = 0;
		const { wallet, path } = await creditNote(edition, env, directory, origin, cookie);
		await wallet({ op: 'grant', key: 'fund:' + key, source: 'fixture', credits: 100 });
		const { data: receipt } = await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: key, body: { message: fixture.agent.message },
		});
		const conversation = path + '/' + receipt.conversationId;
		return { wallet, conversation, receipt, path: conversation + '/runs/' + receipt.requestId };
	}
	/** Verifies the terminal result and the release of its original hold with a single one-credit spend. */
	async function assertTerminal(entry, status) {
		const { data } = await request(origin, entry.path, 200, { cookie });
		assert.equal(data.status, status);
		assert.equal(data.text, null);
		if (status === 'failed') assert.equal(data.error?.code, 'context_length_exceeded');
		assert.deepEqual(await entry.wallet({ op: 'balance' }), { available: 99, extra: 99, held: 0, owed: 0 });
		assert.deepEqual(run.calls, ['openai', 'openai']);
		assert.ifError(run.error);
	}

	run.current = 'creditFailure';
	const failed = await enqueue('metered-failure');
	if (native) {
		await pauseCreditDebit(schema, async () => {
			await work(edition, env, run);
			const { data } = await request(origin, failed.path, 200, { cookie });
			assert.equal(data.status, 'failed');
			assert.equal(data.error?.code, 'context_length_exceeded');
			assert.equal((await failed.wallet({ op: 'balance' })).extra, 100);
		});
		await delay(1_200);
	}
	await work(edition, env, run);
	await assertTerminal(failed, 'failed');

	run.current = 'creditStop';
	const stopped = await enqueue('metered-stop');
	run.creditReached = Promise.withResolvers();
	run.creditRelease = Promise.withResolvers();
	const working = work(edition, env, run);
	try {
		await bounded(Promise.race([
			run.creditReached.promise,
			working.then(() => { assert.ifError(run.error); throw new Error('Worker ended before the second provider call.'); }),
		]), 15_000, 'Paid tool work before Stop');
		await request(origin, stopped.conversation + '/stop', 204, { cookie, method: 'POST' });
	} finally {
		run.creditRelease.resolve();
		await working;
	}
	await assertTerminal(stopped, 'cancelled');

	if (native) {
		const expired = await enqueue('metered-stop-after-worker-exit');
		run.creditReached = Promise.withResolvers();
		run.creditRelease = Promise.withResolvers();
		let worker;
		try {
			worker = await start({
				...edition, args: edition.worker, env, name: edition.name + ' paid Stop worker', ready: run.creditReached.promise,
			}, 15_000);
			assert.equal((await worker('SIGKILL')).signal, 'SIGKILL');
			worker = undefined;
			await request(origin, expired.conversation + '/stop', 204, { cookie, method: 'POST' });
		} finally {
			run.creditRelease.resolve();
			await worker?.('SIGKILL');
		}
		const table = edition.name === 'Go' ? 'db3_go_jobs' : 'db3_queue_jobs';
		const [lastAttempt] = await admin.query(`UPDATE ${schema}.${table}
			SET attempts=max_attempts,fail_on_expired_final_attempt=TRUE WHERE id=?`, [expired.receipt.jobId]);
		assert.equal(lastAttempt.affectedRows, 1);
		await expireMixedDelivery(edition, schema, expired.receipt.jobId);
		await work(edition, env, run);
		await assertTerminal(expired, 'cancelled');
		const deliveryState = edition.name === 'Go' ? 'state' : 'status';
		const [[delivery]] = await admin.query(`SELECT ${deliveryState} AS status FROM ${schema}.${table} WHERE id=?`, [expired.receipt.jobId]);
		assert.equal(String(delivery.status), 'failed');
	}
	console.log(edition.name + ' settled the saved charge for a failed or stopped turn');
}

/** Kills a worker between the paid hosted response and a read-only application tool result. */
async function recoverHostedTurn(edition, env, schema, run, origin, path, cookie, { rotate = false, files = false } = {}) {
	const model = fixture.hostedSearch.cases[0].model;
	const reference = files ? fixture.fileSearch : fixture.hostedSearch;
	const expected = files ? [['files', 'success']] : [['failed', 'error'], ['open', 'success'], ['search', 'success']];
	const searchEnv = {
		...env, AI_PROVIDER_CHAIN: files ? 'groq,openai' : 'openai', OPENAI_MODEL: model, DB3_AI_MODEL: model,
		DB3_NOTES_WEB_SEARCH_MAX_CALLS: files ? '' : '3', DB3_NOTES_FILE_SEARCH_STORE: files ? reference.store : '',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '',
	};
	run.current = files ? 'fileSearchRecovery' : 'hostedRecovery';
	run.models = { ...fixture.modelByProvider, openai: model };
	run.calls.length = 0;
	run.firstMixedResponse = Promise.withResolvers();
	const db = new URL(searchEnv.DATABASE_URL);
	const lock = await createConnection({
		host: db.hostname, port: Number(db.port || 3306), user: decodeURIComponent(db.username),
		password: decodeURIComponent(db.password), database: schema, connectTimeout: 5_000,
	});
	/** Prevents only the test note read after the provider has received the initial request. */
	run.pauseNoteRead = async () => {
		const table = { TypeScript: 'notes', Go: 'db3_go_notes', Rust: 'demo_notes' }[edition.name];
		await lock.query({ sql: `LOCK TABLES ${table} WRITE`, timeout: 5_000 });
	};
	let worker, stopHost;
	try {
		stopHost = await start({ ...edition, env: searchEnv });
		const { data: queued } = await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: `${files ? 'files' : 'web'}-${rotate ? 'rotated' : 'interrupted'}-hosted-note`,
			body: { message: reference.message },
		});
		const conversation = `${path}/${queued.conversationId}`;
		try {
			worker = await start({ ...edition, name: edition.name + ' mixed-tool worker', args: edition.worker, env: searchEnv,
				ready: run.firstMixedResponse.promise }, 12_000);
			await waitForMixedCheckpoint(edition, schema, queued, run, files);
			assert.deepEqual(await searchReceipts(edition.name, schema, queued.conversationId, files), expected);
			assert.equal((await worker('SIGKILL')).signal, 'SIGKILL');
			worker = undefined;
		} catch (error) {
			assert.ifError(run.error);
			throw error;
		} finally {
			try { await worker?.('SIGKILL'); } finally { await lock.query('UNLOCK TABLES'); }
		}
		await expireMixedDelivery(edition, schema, queued.jobId);
		const replacement = rotate
			? { ...searchEnv, OPENAI_API_KEY: 'revoked-fixture-account', DB3_AI_API_KEY: 'revoked-fixture-account' }
			: searchEnv;
		await work(edition, replacement, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, rotate ? ['openai'] : ['openai', 'openai']);
		assert.equal((await stopHost()).code, 0);
		stopHost = undefined;
		stopHost = await start({ ...edition, env: searchEnv });
		const resultPath = `${conversation}/runs/${queued.requestId}`;
		const { data: result } = await request(origin, resultPath, 200, { cookie });
		assert.equal(result.status, rotate ? 'failed' : 'completed');
		if (!rotate) {
			assert.ok(result.text.includes(files ? reference.reply : 'Public guidance supports the handover'));
			if (files) {
				const snapshot = await readNotesConversationSnapshot(origin, cookie, conversation);
				const message = snapshot.timeline.find(item => item.kind === 'message' && item.role === 'assistant');
				assert.deepEqual(message.citations.map(({ type, fileId, title, index }) => ({ type, fileId, title, index })), [
					{ type: 'file', fileId: reference.fileId, title: reference.title, index: 0 },
				]);
				assert.ok(agentMarkdownWithCitations(message.content, message.citations).includes(reference.title));
			}
		}
		const { data: usage } = await request(origin, resultPath + '/usage', 200, { cookie });
		assert.equal(usage.knownCostUSD, rotate ? reference.initialCostUSD ?? reference.cases[0].knownCostUSD : reference.recoveryCostUSD);
		assert.equal(usage.completeCostUSD, usage.knownCostUSD);
		assert.equal(usage.providerRequestCount, rotate ? 1 : 2);
		assert.deepEqual(await searchReceipts(edition.name, schema, queued.conversationId, files), expected);
	} finally {
		try { await stopHost?.(); } finally { await lock.end(); }
	}
}

/** Verifies the ordinary public Notes routes and the standalone queue worker with the same ordered providers. */
async function exercise(edition, provider, cert) {
	const schema = 'notesfailover_' + randomBytes(6).toString('hex');
	const port = await availablePort();
	const origin = 'http://127.0.0.1:' + port;
	const directory = resolve(root, edition.name);
	await mkdir(directory);
	/** Gives every account separate, fixture-only connection settings. */
	const endpoint = name => `${provider}/${edition.name}/${name}/v1`;
	const db = new URL(database);
	db.pathname = '/' + schema;
	const dsn = `${decodeURIComponent(db.username)}:${decodeURIComponent(db.password)}@tcp(127.0.0.1:${db.port})/${schema}?parseTime=true`;
	const env = {
		...process.env, NODE_ENV: 'test', APP_ORIGIN: origin, HOST: '127.0.0.1', PORT: String(port),
		APP_KEY: 'base64:' + randomBytes(32).toString('base64'), DB_CONNECTION: 'mariadb', DATABASE_URL: db.toString(),
		STRIPE_SECRET_KEY: '',
		DB3_DEMO_DATABASE_URL: db.toString(), DB3_DATABASE_DSN: dsn, DB3_DEMO_DATA_ROOT: directory,
		DB3_DEMO_PORT: String(port), DB3_NOTES_FILES: resolve(directory, 'files'), DB3_DEMO_AI_MODE: 'live',
		OPENAI_API_KEY: 'failover-test-openai', OPENAI_BASE_URL: endpoint('openai'), OPENAI_MODEL: fixture.modelByProvider.openai,
		DB3_AI_API_KEY: 'failover-test-openai', DB3_AI_MODEL: fixture.modelByProvider.openai, DB3_AI_BASE_URL: endpoint('openai'),
		OPENROUTER_API_KEY: 'failover-test-openrouter', OPENROUTER_BASE_URL: endpoint('openrouter'), OPENROUTER_MODEL: fixture.modelByProvider.openrouter,
		GROQ_API_KEY: 'failover-test-groq', GROQ_BASE_URL: endpoint('groq'), GROQ_MODEL: fixture.modelByProvider.groq,
		DEEPSEEK_API_KEY: 'disabled-fixture-key', DEEPSEEK_MODEL: 'disabled-fixture-model', DEEPSEEK_BASE_URL: endpoint('deepseek'),
		XAI_API_KEY: '', XAI_MODEL: 'incomplete-provider-fixture', XAI_BASE_URL: endpoint('xai'),
		AI_PROVIDER_CHAIN: 'deepseek, xai, groq, openai, openrouter', AI_PROVIDER_DISABLED: 'deepseek', AI_PROVIDER_OUTAGE: '',
		DB3_NOTES_AI_INACTIVITY_TIMEOUT_MS: inactivityOnly ? String(inactivity.timeoutMs) : '',
		...(inactivityOnly ? { AI_PROVIDER_CHAIN: 'openai, openrouter' } : {}),
		DB3_NOTES_SUMMARY_PROVIDERS: '', DB3_NOTES_ASSISTANT_PROVIDERS: '',
		DB3_NOTES_WEB_SEARCH_MAX_CALLS: '', DB3_NOTES_AI_CREDITS: '', DB3_NOTES_AI_MAX_CREDITS_PER_RUN: '', DB3_NOTES_AI_OUTPUT_BUDGET: '', DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '',
		DB3_AI_CA_FILE: cert, OPENAI_AGENTS_TRACING_DISABLED: 'true', AI_RATE_LIMITER_DISABLED: 'false', DB3_AI_RATE_LIMIT_SCOPE: '',
		DB3_NOTES_COMPACT_AFTER_TOKENS: '12000', DB3_NOTES_CONTEXT_WINDOW_TOKENS: '', DB3_NOTES_EMBEDDING_MODEL: '', DB3_NOTES_IMAGE_MODEL: '',
		DB3_NOTES_FILE_SEARCH_STORE: '',
		QUEUE_DRIVER: 'database', QUEUE_WORKER: 'false', QUEUE_REDIS_URL: '', DB3_NOTES_QUEUE_URL: '', DB3_NOTES_QUEUE_PREFIX: '',
		DB3_NOTES_REALTIME_URL: '', DB3_NOTES_REALTIME_TOKEN: '', DB3_NOTES_CACHE_URL: '', DB3_NOTES_DISK: '', DB3_STORAGE_DISKS: '',
		DB3_NOTES_WORKFLOW_WEBHOOKS: '', DB3_NOTES_MACHINE_GRANT_FILE: '', GOOGLE_AUTH_CLIENT_ID: '',
		DB3_NOTES_RECOVERY_PROVIDER: '', DB3_NOTES_RECOVERY_OUTBOX: '', DB3_NOTES_NOTIFICATION_PROVIDER: '', DB3_NOTES_NOTIFICATION_OUTBOX: '',
		...(chatAccountsOnly ? {
			AI_PROVIDER_CHAIN: [...fixture.chatAccounts.providers, 'openai'].join(','), AI_PROVIDER_DISABLED: '',
			XAI_API_KEY: 'failover-test-xai', XAI_MODEL: fixture.modelByProvider.xai,
			DEEPSEEK_API_KEY: 'failover-test-deepseek', DEEPSEEK_MODEL: fixture.modelByProvider.deepseek,
			DB3_NOTES_COMPACT_AFTER_TOKENS: '',
		} : {}),
		...(previewOnly || approvalOnly || modelInputOnly ? {
			AI_PROVIDER_CHAIN: 'openai', DB3_NOTES_AI_CREDITS: '1', DB3_NOTES_AGENT_ATTENTION: previewOnly ? '1' : '',
			DB3_NOTES_COMPACT_AFTER_TOKENS: '', AI_RATE_LIMITER_DISABLED: 'true',
		} : {}),
		...(approvalOnly || modelInputOnly ? {
			OPENAI_MODEL: fixture.creditBudget.model, DB3_AI_MODEL: fixture.creditBudget.model,
		} : {}),
	};
	delete env.DB3_NOTES_FLOW_FILE;
	const run = { current: '', calls: [], ...(approvalOnly || modelInputOnly ? { models: { openai: fixture.creditBudget.model } } : {}) };
	runs.set(edition.name, run);
	await admin.query('CREATE DATABASE ' + schema);
	const host = { ...edition, env };
	let stop;
	try {
		prepare(edition.name + ' Notes migrate', edition.migration.command ?? edition.command, edition.migration.args, edition.cwd, env);
		stop = await start(host);
		const { cookie } = await request(origin, '/api/register', 201, { method: 'POST', body: {
			name: 'Provider failover fixture', email: 'provider-failover@example.test', password: 'fixture-password-123',
		} });
		assert.ok(cookie);
		/** Creates a real saved note for a synthetic model case. */
		const addNote = async ({ title, body }) => (await request(origin, '/api/notes', 201, {
			method: 'POST', cookie, body: { title, body },
		})).data.note.id;
		if (previewOnly) {
			await verifyRequestPreview(edition, env, directory, schema, origin, cookie, await addNote(fixture.plain), run);
			return;
		}
		if (modelInputOnly) {
			const note = await addNote(fixture.plain);
			const wrongNote = await addNote({ title: 'Another saved note', body: 'Its attachments belong to this note.' });
			await verifyHandoffModelInput(edition, env, schema, origin, cookie, note, wrongNote, run);
			return;
		}
		if (approvalOnly) {
			await verifyOutputApproval(edition, env, directory, schema, origin, cookie, run);
			return;
		}
		if (inactivityOnly) {
			await exerciseInactivity(edition, env, run, origin, await addNote(fixture.plain), cookie);
			return;
		}
		if (fileSearchOnly) {
			const note = await addNote(fixture.plain);
			assert.equal((await stop()).code, 0);
			stop = undefined;
			await exerciseFileSearch(edition, env, schema, run, origin, note, cookie);
			return;
		}
		if (chatAccountsOnly) {
			const deliveries = await exerciseChatAccounts(edition, env, run, origin, cookie, await addNote(fixture.plain));
			assert.equal((await stop()).code, 0);
			stop = undefined;
			stop = await start(host);
			await verifyChatAccountReceipts(edition, schema, origin, cookie, deliveries);
			console.log(`${edition.name} retained Groq, xAI and DeepSeek Chat tool turns and their provider usage.`);
			return;
		}
		let plainID;
		for (const name of ['plain', 'structured', 'authentication', 'contextLimit']) {
			run.current = name;
			run.calls.length = 0;
			const note = await addNote(fixture[name]);
			const terminal = name === 'authentication' || name === 'contextLimit';
			const path = `/api/notes/${note}`;
			const result = (await request(origin, path + '/summarise', terminal ? 502 : 200, {
				method: 'POST', cookie, ...(name === 'structured' ? { body: { format: 'structured' } } : {}),
			})).data;
			assert.ifError(run.error);
			assert.deepEqual(run.calls, terminal ? ['openai'] : ['openai', 'openrouter']);
			if (terminal) continue;
			if (name === 'plain') {
				plainID = note;
				assert.equal(result.text, fixture.plain.reply);
			} else {
				assert.deepEqual(result.data, fixture.structured.data);
			}
			assert.deepEqual((await attempts(edition.name, schema, result.aiRequestId))
				.map(row => ({ ...row, model: String(row.model), tokens: Number(row.tokens), cost: row.cost == null ? null : Number(row.cost) })), [
				{ provider: 'openai', model: fixture.modelByProvider.openai, status: 'failed', tokens: fixture.failedUsage.total_tokens, cost: null },
				{ provider: 'openrouter', model: fixture.modelByProvider.openrouter, status: 'completed', tokens: fixture.completedUsage.total_tokens, cost: fixture.openRouterCostUSD },
			]);
			const { messages } = (await request(origin, path + '/summaries/' + result.conversationId, 200, { cookie })).data;
			assert.deepEqual(messages.map(message => message.role), ['user', 'assistant']);
		}
		run.current = 'agent';
		run.calls.length = 0;
		const path = `/api/notes/${plainID}/conversation`;
		const { data: queued } = await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: 'provider-failover-fixture', body: { message: fixture.agent.message },
		});
		await work(edition, env, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['groq', 'openai', 'openrouter', 'openrouter']);
		// Earlier native audit records retained the complete cost alone.
		if (edition.name === 'Go') {
			await admin.query(`UPDATE ${schema}.db3_go_ai_provider_attempts SET known_cost_usd=NULL WHERE request_id=?`, [queued.requestId]);
		} else if (edition.name === 'Rust') {
			await admin.query(`UPDATE ${schema}.db3_ai_requests SET response=JSON_REMOVE(response,'$.usage.known_cost_usd')
				WHERE parent_request_id=? AND response IS NOT NULL`, [queued.requestId]);
		}
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start(host);
		const resultPath = `${path}/${queued.conversationId}/runs/${queued.requestId}`;
		const { data: completed } = await request(origin, resultPath, 200, { cookie });
		assert.equal(completed.status, 'completed');
		assert.equal(completed.text, fixture.agent.reply);
		const { data: failedOverUsage } = await request(origin, resultPath + '/usage', 200, { cookie });
		assert.equal(failedOverUsage.knownCostUSD, 2 * fixture.openRouterCostUSD);
		assert.equal(failedOverUsage.completeCostUSD, null);
		assert.ok(failedOverUsage.unpricedRequestCount > 0);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		stop = await start({ ...host, env: { ...env, AI_PROVIDER_CHAIN: 'openrouter', OPENAI_API_KEY: '', DB3_AI_API_KEY: '' } });
		run.current = 'plain';
		run.calls.length = 0;
		const alternateOnly = (await request(origin, `/api/notes/${plainID}/summarise`, 200, { method: 'POST', cookie })).data;
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openrouter']);
		assert.equal(alternateOnly.text, fixture.plain.reply);

		assert.equal((await stop()).code, 0);
		stop = undefined;
		const profileEnv = {
			...env, AI_PROVIDER_CHAIN: 'openai', OPENROUTER_MODEL: '', DB3_NOTES_AI_CREDITS: '1',
			QUEUE_RETRY_DELAY_SECONDS: '1',
			DB3_NOTES_SUMMARY_PROVIDERS: JSON.stringify(fixture.selection.summary),
			DB3_NOTES_ASSISTANT_PROVIDERS: JSON.stringify(fixture.selection.assistant),
		};
		stop = await start({ ...host, env: profileEnv });
		run.profile = 'configured';
		run.models = Object.fromEntries(fixture.selection.summary.map(({ provider, model }) => [provider, model]));
		run.calls.length = 0;
		await request(origin, `/api/notes/${plainID}/summarise`, 400, { method: 'POST', cookie, body: { provider: 'xai' } });
		await request(origin, path + '/queue', 400, { method: 'POST', cookie, body: { message: fixture.agent.message, model: 'untrusted' } });
		assert.deepEqual(run.calls, []);
		const selectedText = (await request(origin, `/api/notes/${plainID}/summarise`, 200, { method: 'POST', cookie })).data;
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openrouter', 'openai']);
		assert.equal(selectedText.text, fixture.plain.reply);
		assert.deepEqual((await attempts(edition.name, schema, selectedText.aiRequestId))
			.map(({ provider, model, status }) => ({ provider, model: String(model), status })), [
			{ provider: 'openrouter', model: run.models.openrouter, status: 'failed' },
			{ provider: 'openai', model: run.models.openai, status: 'completed' },
		]);
		run.current = 'structured';
		run.calls.length = 0;
		const structuredNote = await addNote(fixture.structured);
		const selectedData = (await request(origin, `/api/notes/${structuredNote}/summarise`, 200, {
			method: 'POST', cookie, body: { format: 'structured' },
		})).data;
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openrouter']);
		assert.deepEqual(selectedData.data, fixture.structured.data);

		run.current = 'agent';
		run.models = Object.fromEntries(fixture.selection.assistant.map(({ provider, model }) => [provider, model]));
		run.calls.length = 0;
		const submit = {
			method: 'POST', cookie, idempotencyKey: 'provider-selection-fixture', body: { message: fixture.agent.message },
		};
		const { data: refused } = await request(origin, path + '/queue', 402, submit);
		assert.equal(refused.code, 'ai_credits_exhausted');
		assert.deepEqual(run.calls, []);
		const wallet = await noteCreditWallet(edition, profileEnv, directory, origin, cookie, plainID);
		await wallet({ op: 'grant', key: 'provider-selection-pack', source: 'fixture', credits: 2 });
		await wallet({ op: 'set-allowance', allowance: { credits: 3 } });
		const funded = await wallet({ op: 'balance' });
		assert.deepEqual(funded, { available: 5, extra: 2, held: 0, owed: 0, monthly: { credits: 3, left: 3, endsAt: funded.monthly.endsAt } });
		const { data: selectedJob } = await request(origin, path + '/queue', 202, submit);
		const selectedPath = `${path}/${selectedJob.conversationId}/runs/${selectedJob.requestId}`;
		if (edition.name !== 'TypeScript') {
			await pauseCreditDebit(schema, async () => {
				await work(edition, profileEnv, run);
				assert.ifError(run.error);
				assert.deepEqual(run.calls, ['openrouter', 'openrouter']);
				const pending = (await request(origin, selectedPath, 200, { cookie })).data;
				assert.equal(pending.status, edition.name === 'Rust' ? 'running' : 'queued');
				assert.equal(pending.text, null);
				assert.deepEqual(await wallet({ op: 'balance' }), { ...funded, available: 4, held: 1 });
			});
			await delay(1_200);
		}
		await work(edition, profileEnv, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openrouter', 'openrouter']);
		assert.equal((await request(origin, selectedPath, 200, { cookie })).data.text, fixture.agent.reply);
		const { data: selectedUsage } = await request(origin, selectedPath + '/usage', 200, { cookie });
		assert.equal(selectedUsage.knownCostUSD, 2 * fixture.openRouterCostUSD);
		assert.equal(selectedUsage.completeCostUSD, selectedUsage.knownCostUSD);
		assert.equal(selectedUsage.unpricedRequestCount, 0);
		assert.deepEqual(await wallet({ op: 'balance' }), { ...funded, available: 4, monthly: { ...funded.monthly, left: 2 } });
		const emptied = await wallet({ op: 'spend', key: 'unrelated-fixture-debit', source: 'fixture', credits: 4 });
		assert.equal(emptied.available, 0);
		assert.deepEqual((await request(origin, path + '/queue', 202, submit)).data, selectedJob);
		assert.equal((await request(origin, path + '/queue', 402, {
			...submit, idempotencyKey: 'new-unfunded-turn',
		})).data.code, 'ai_credits_exhausted');
		await work(edition, profileEnv, run);
		assert.deepEqual(run.calls, ['openrouter', 'openrouter'], 'Retrying an accepted receipt cannot execute the paid turn again.');
		assert.equal((await wallet({ op: 'balance' })).available, 0);
		const receipt = 'ai-run:' + selectedJob.requestId;
		const [debits] = await admin.query(edition.name === 'TypeScript'
			? `SELECT credits,source FROM ${schema}.billing_credit_spends WHERE \`key\`=?`
			: `SELECT credits,source_name AS source FROM ${schema}.db3_credit_spends WHERE receipt=?`, [receipt]);
		assert.deepEqual(debits.map(({ credits, source }) => ({ credits: Number(credits), source })), [{ credits: 1, source: 'NoteAssistant' }]);
		console.log(edition.name + ' refused a new empty-wallet turn and settled saved usage once from the Notes allowance');
		assert.equal((await stop()).code, 0);
		stop = undefined;

		const { model, maxPerRun } = fixture.creditBudget;
		const cappedEnv = {
			...env, AI_PROVIDER_CHAIN: 'openai', OPENAI_MODEL: model, DB3_AI_MODEL: model,
			DB3_NOTES_ASSISTANT_PROVIDERS: JSON.stringify([{ provider: 'openai', model }]),
			DB3_NOTES_AI_CREDITS: '1', DB3_NOTES_AI_MAX_CREDITS_PER_RUN: String(maxPerRun),
			// Exercise wallet concurrency independently of the provider's cold-start capacity gate.
			AI_RATE_LIMITER_DISABLED: 'true',
		};
		stop = await start({ ...host, env: cappedEnv });
		run.models = { openai: model };
		run.current = 'creditRace';
		run.calls.length = 0;
		const raceNote = await addNote(fixture.plain);
		const raceWallet = await noteCreditWallet(edition, cappedEnv, directory, origin, cookie, raceNote);
		await raceWallet({ op: 'grant', key: 'race-fund', source: 'fixture', credits: 1 });
		/** Submits a separate queued conversation on the chosen wallet. */
		const submitPaid = async (note, key) => (await request(origin, `/api/notes/${note}/conversation/queue`, 202, {
			...submit, idempotencyKey: key,
		})).data;
		/** Reads the owner's saved run through the regular authenticated route. */
		const readPaid = async (note, receipt) => (await request(origin,
			`/api/notes/${note}/conversation/${receipt.conversationId}/runs/${receipt.requestId}`, 200, { cookie })).data;
		const contenders = [await submitPaid(raceNote, 'race-first'), await submitPaid(raceNote, 'race-second')];
		run.creditReached = Promise.withResolvers();
		run.creditRelease = Promise.withResolvers();
		const holding = work(edition, cappedEnv, run);
		try {
			await bounded(Promise.race([
				run.creditReached.promise,
				holding.then(() => { assert.ifError(run.error); throw new Error('Worker exited before holding the last credit.'); }),
			]), 15_000, 'Last credit provider hold');
			assert.deepEqual(await raceWallet({ op: 'balance' }), { available: 0, extra: 1, held: 1, owed: 0 });
			await work(edition, cappedEnv, run);
			assert.deepEqual(run.calls, ['openai']);
		} finally {
			run.creditRelease.resolve();
			await holding;
		}
		const observed = await Promise.all(contenders.map(receipt => readPaid(raceNote, receipt)));
		assert.deepEqual(observed.map(result => result.status).sort(), ['completed', 'failed']);
		assert.equal(observed.find(result => result.status === 'completed').text, fixture.agent.reply);
		assert.equal(observed.find(result => result.status === 'failed').error?.code, 'credits_exhausted');
		assert.deepEqual(await raceWallet({ op: 'balance' }), { available: 0, extra: 0, held: 0, owed: 0 });
		assert.ifError(run.error);

		run.current = 'creditCap';
		run.calls.length = 0;
		const cappedNote = await addNote(fixture.plain);
		const capWallet = await noteCreditWallet(edition, cappedEnv, directory, origin, cookie, cappedNote);
		await capWallet({ op: 'grant', key: 'cap-fund', source: 'fixture', credits: 2 });
		const capped = await submitPaid(cappedNote, 'run-cap');
		await work(edition, cappedEnv, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openai']);
		const limited = await readPaid(cappedNote, capped);
		assert.equal(limited.status, 'failed');
		assert.equal(limited.error?.code, 'ai_allowance_exceeded');
		assert.deepEqual(await capWallet({ op: 'balance' }), { available: 1, extra: 1, held: 0, owed: 0 });
		console.log(edition.name + ' held the last credit across workers, lowered the request ceiling and charged the metered first call');
		await verifyDirectCredits(edition, cappedEnv, directory, schema, origin, cookie, run);
		await verifyHeldAgentCredits(edition, cappedEnv, directory, origin, run);
		await verifyHandoffCredits(edition, cappedEnv, directory, schema, origin, cookie, run);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		const terminalEnv = { ...cappedEnv, DB3_NOTES_AI_MAX_CREDITS_PER_RUN: '0', QUEUE_RETRY_DELAY_SECONDS: '1' };
		stop = await start({ ...host, env: terminalEnv });
		await verifyTerminalCredits(edition, terminalEnv, directory, schema, origin, cookie, run);
		await verifyDirectTerminalCredits(edition, terminalEnv, directory, origin, cookie, run);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		const nestedEnv = { ...terminalEnv, DB3_NOTES_AI_MAX_CREDITS_PER_RUN: String(fixture.nestedCredits.maxPerRun) };
		stop = await start({ ...host, env: nestedEnv });
		await verifyNestedCredits(edition, nestedEnv, directory, schema, origin, cookie, run);
		assert.equal((await stop()).code, 0);
		stop = undefined;
		const accountEnv = {
			...env, AI_PROVIDER_CHAIN: 'openai,openrouter', AI_RATE_LIMITER_DISABLED: 'true',
			DB3_NOTES_AI_ACCOUNT_ALLOWANCE: '1', DB3_NOTES_COMPACT_AFTER_TOKENS: '',
		};
		stop = await start({ ...host, env: accountEnv });
		await verifyAccountAllowance(edition, accountEnv, directory, schema, origin, cookie, run);
		await verifyHeldAccountAllowance(edition, accountEnv, directory, origin, run);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		stop = await start({ ...host, env: {
			...env, AI_PROVIDER_CHAIN: 'openrouter', DB3_NOTES_SUMMARY_PROVIDERS: '[]',
			GROQ_BASE_URL: 'unused-fixture-endpoint',
		} });
		run.profile = 'empty';
		run.models = undefined;
		run.current = 'plain';
		run.calls.length = 0;
		const original = (await request(origin, `/api/notes/${plainID}/summarise`, 200, { method: 'POST', cookie })).data;
		assert.ifError(run.error);
		assert.deepEqual(run.calls, ['openai']);
		assert.equal(original.text, fixture.plain.reply);
		assert.equal((await stop()).code, 0);
		stop = undefined;

		run.current = 'hosted';
		for (const prices of fixture.hostedSearch.cases) {
			run.models = { ...fixture.modelByProvider, openai: prices.model };
			run.calls.length = 0;
			const searchEnv = {
				...env, AI_PROVIDER_CHAIN: 'groq,openai', OPENAI_MODEL: prices.model, DB3_AI_MODEL: prices.model,
				DB3_NOTES_WEB_SEARCH_MAX_CALLS: '3', DB3_NOTES_COMPACT_AFTER_TOKENS: '',
			};
			stop = await start({ ...host, env: searchEnv });
			const { data: queuedSearch } = await request(origin, path + '/queue', 202, {
				method: 'POST', cookie, idempotencyKey: `hosted-${prices.model}`, body: { message: fixture.hostedSearch.message },
			});
			await work(edition, searchEnv, run);
			assert.ifError(run.error);
			assert.deepEqual(run.calls, ['openai']);
			assert.equal((await stop()).code, 0);
			stop = undefined;
			stop = await start({ ...host, env: searchEnv });
			const conversation = `${path}/${queuedSearch.conversationId}`;
			const resultPath = `${conversation}/runs/${queuedSearch.requestId}`;
			const { data: result } = await request(origin, resultPath, 200, { cookie });
			assert.equal(result.status, 'completed');
			assert.ok(result.text.includes('Public guidance supports the handover'));
			const { data: usage } = await request(origin, resultPath + '/usage', 200, { cookie });
			assert.equal(usage.providerRequestCount, 1);
			assert.equal(usage.knownCostUSD, prices.knownCostUSD);
			assert.equal(usage.completeCostUSD, prices.completeCostUSD);
			const snapshot = await readNotesConversationSnapshot(origin, cookie, conversation);
			const message = snapshot.timeline.find(item => item.kind === 'message' && item.role === 'assistant');
			assert.equal(message.citations.length, 1);
			const { url, title, startIndex, endIndex } = message.citations[0];
			assert.equal(url, fixture.hostedSearch.url);
			assert.equal(title, fixture.hostedSearch.title);
			assert.equal(startIndex, fixture.hostedSearch.reply.indexOf('[1]'));
			assert.equal(endIndex, startIndex + 3);
			assert.deepEqual(await searchReceipts(edition.name, schema, queuedSearch.conversationId), [
				['failed', 'error'], ['open', 'success'], ['search', 'success'],
			]);
			assert.deepEqual(run.calls, ['openai']);
			assert.equal((await stop()).code, 0);
			stop = undefined;
		}
		await recoverHostedTurn(edition, env, schema, run, origin, path, cookie);
		await recoverHostedTurn(edition, env, schema, run, origin, path, cookie, { rotate: true });
		console.log(`${edition.name} Notes verified hosted search pricing, mixed-tool recovery and the original provider account fence`);
		await exerciseFileSearch(edition, env, schema, run, origin, plainID, cookie);
	} finally {
		runs.delete(edition.name);
		try { await stop?.(); } finally { await admin.query('DROP DATABASE ' + schema); }
	}
}

/** Verifies the same private file search and credential-rotation refusal through the Notes worker. */
async function exerciseFileSearch(edition, env, schema, run, origin, note, cookie) {
	const path = `/api/notes/${note}/conversation`;
	await recoverHostedTurn(edition, env, schema, run, origin, path, cookie, { files: true });
	await recoverHostedTurn(edition, env, schema, run, origin, path, cookie, { files: true, rotate: true });
	console.log(`${edition.name} Notes retained file search receipts, citations and charges across worker recovery`);
}

/** Exercises retry, fallback, progress and post-output refusal through real queued Notes agents. */
async function exerciseInactivity(edition, env, run, origin, note, cookie) {
	assert.equal(inactivity.version, 1);
	assert.ok(inactivity.frameIntervalMs < inactivity.timeoutMs
		&& inactivity.frameIntervalMs * inactivity.progressFrames > inactivity.timeoutMs);
	const path = `/api/notes/${note}/conversation`;
	for (const [name, status, providers] of [
		['inactivityFallback', 'completed', ['openai', 'openrouter']],
		['inactivityProgress', 'completed', ['openai']],
		['inactivityAfterEvent', 'failed', ['openai']],
		['inactivityAfterText', 'failed', ['openai']],
		['inactivityRetry', 'queued', ['openai', 'openrouter']],
	]) {
		run.current = name;
		run.calls.length = 0;
		run.streams = [];
		const { data: queued } = await request(origin, path + '/queue', 202, {
			method: 'POST', cookie, idempotencyKey: name, body: { message: inactivity.prompt },
		});
		await work(edition, env, run);
		assert.ifError(run.error);
		assert.deepEqual(run.calls, providers, name);
		await bounded(Promise.all(run.streams), 5_000, 'provider connections close after the worker exits');
		const { data: saved } = await request(origin, `${path}/${queued.conversationId}/runs/${queued.requestId}`, 200, { cookie });
		assert.equal(saved.status, status, name);
		if (status === 'completed') assert.equal(saved.text, inactivity.completed);
		if (status === 'failed') assert.equal(saved.error?.code, inactivity.code);
	}
	console.log(`${edition.name} Notes timed out silent providers, completed a longer active stream and stopped replay after output`);
}

try {
	const cert = resolve(root, 'provider.pem');
	const key = resolve(root, 'provider.key');
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
		'-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15_000 });
	const plain = 'http://127.0.0.1:' + await listen(http(simulate));
	const secure = 'https://127.0.0.1:' + await listen(https({ key: await readFile(key), cert: await readFile(cert) }, simulate));
	const editions = notesAiRoles(go, rust, root);
	admin = await createConnection({ host: database.hostname, port: Number(database.port || 3306), user: decodeURIComponent(database.username),
		password: decodeURIComponent(database.password), connectTimeout: 5_000 });
	for (const edition of editions) {
		await verifyCompatibilityCase(caseId, edition.name, () => exercise(edition, edition.name === 'Go' ? secure : plain, cert));
	}
} finally {
	try { await admin?.end(); } finally {
		try {
			await Promise.all(servers.map(server => new Promise(closed => {
				server.close(closed);
				server.closeAllConnections();
			})));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}
