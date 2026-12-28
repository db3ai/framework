import { describe, expect, it, vi } from 'vitest';
import { providerBudgetFetch } from '../providerBudgetFetch.js';
import type { AIProviderBudgetInput, AIProviderBudgetResult } from '../contracts/AIProviderBudget.js';

const context: Omit<AIProviderBudgetInput, 'request'> = { provider: 'openai', model: 'gpt-6-sol', operation: 'agents.run.attempt', aiRequest: null, rootAiRequest: null };

interface BudgetCase {
	name: string;
	endpoint: string;
	operation: string;
	request: Record<string, unknown>;
	replace?: Record<string, unknown>;
	settlementFails?: boolean;
	status?: number;
	json?: Record<string, unknown>;
	raw?: string;
	stream?: Array<Record<string, unknown>>;
	deny?: boolean;
	cancelBeforeDispatch?: boolean;
	expiredDeadline?: boolean;
	cancelActiveStream?: boolean;
	transportFailure?: boolean;
	outcome?: Omit<AIProviderBudgetResult, 'payload'>;
}

const fixture = JSON.parse(readFileSync(new URL('../../../../../contracts/fixtures/ai-provider-budget-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	model: string;
	user: string;
	scope: string;
	cases: BudgetCase[];
};

describe('shared provider HTTP budget contract v1', () => {
	/** Exercises the same simulated HTTP responses and accounting evidence as the two native adapters. */
	it.each(fixture.cases)('$name', async entry => {
		expect(fixture.version).toBe(1);
		const controller = new AbortController();
		const body = { ...entry.request, model: fixture.model };
		const wire = entry.stream?.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
			?? entry.raw ?? JSON.stringify(entry.json);
		let reserves = 0;
		let dispatches = 0;
		const outcomes: AIProviderBudgetResult[] = [];
		const diagnostics: unknown[] = [];
		const call = providerBudgetFetch(async (_url, init) => {
			dispatches++;
			expect(reserves).toBe(1);
			expect(JSON.parse(String(init!.body))).toEqual({ ...body, ...entry.replace });
			if (entry.transportFailure) throw new TypeError('provider connection closed');
			const responseBody = entry.cancelActiveStream ? new ReadableStream({
				/** Emits the partial response and leaves the stream open until the consumer cancels. */
				start(stream) { stream.enqueue(new TextEncoder().encode(wire)); },
			}) : wire;
			return new Response(responseBody, { status: entry.status, headers: {
				'content-type': entry.stream ? 'text/event-stream' : 'application/json',
			} });
		}, `https://provider.test${entry.endpoint}`, { body: JSON.stringify(body), signal: controller.signal }, {
			...context, operation: entry.operation, user: fixture.user, scope: fixture.scope,
		}, async input => {
			reserves++;
			expect(input).toMatchObject({ provider: 'openai', endpoint: entry.endpoint, model: fixture.model,
				operation: entry.operation, user: fixture.user, scope: fixture.scope, request: body });
			if (entry.deny) throw new Error('budget exhausted');
			if (entry.cancelBeforeDispatch) controller.abort(new Error('cancelled after reserve'));
			return {
				request: entry.replace ? { ...input.request, ...entry.replace } : undefined,
				deadline: entry.expiredDeadline ? new Date(0) : undefined,
				/** Captures evidence before simulating a failure in the application's accounting store. */
				async settle(outcome) {
					outcomes.push(outcome);
					if (entry.settlementFails) throw new Error('bookkeeping offline');
				},
			};
		}, error => { diagnostics.push(error); });
		if (entry.deny || entry.cancelBeforeDispatch || entry.expiredDeadline) {
			await expect(call).rejects.toThrow(entry.deny ? 'budget exhausted' : entry.expiredDeadline ? 'deadline passed' : 'cancelled after reserve');
			expect(dispatches).toBe(0);
		} else if (entry.transportFailure) {
			await expect(call).rejects.toThrow('provider connection closed');
			expect(dispatches).toBe(1);
		} else {
			const response = await call;
			expect(response.status).toBe(entry.status);
			if (entry.cancelActiveStream) {
				const reader = response.body!.getReader();
				const frame = await reader.read();
				expect(new TextDecoder().decode(frame.value)).toBe(wire);
				await reader.cancel();
			} else {
				expect(await response.text()).toBe(wire);
			}
			expect(dispatches).toBe(1);
		}
		const last = entry.stream?.at(-1);
		const payload = entry.cancelBeforeDispatch || entry.expiredDeadline ? { error: 'Cancelled before provider dispatch.' }
			: entry.json ?? last?.response ?? last ?? null;
		expect(outcomes).toEqual(entry.outcome ? [{ ...entry.outcome, payload }] : []);
		expect(diagnostics).toHaveLength(entry.settlementFails ? 1 : 0);
	});
});

describe('provider budget HTTP lifecycle', () => {
	it('reserves every HTTP call before external work and applies bounded replacement requests', async () => {
		const events: string[] = [];
		let sent = '';
		const response = await providerBudgetFetch(async (_url, init) => { events.push('provider'); sent = String(init?.body); return Response.json({ usage: { input_tokens: 3, output_tokens: 2 } }); }, 'https://provider.test/responses', { body: JSON.stringify({ model: 'gpt-6-sol', max_output_tokens: 20_000 }) }, context, async input => { events.push('reserve'); return { request: { ...input.request, max_output_tokens: 400 }, async settle(result) { events.push('settle'); expect(result.payload?.usage).toEqual({ input_tokens: 3, output_tokens: 2 }); } }; });
		expect(response.status).toBe(200);
		expect(JSON.parse(sent).max_output_tokens).toBe(400);
		expect(events).toEqual(['reserve', 'provider', 'settle']);
	});
	it('sends file uploads and other non-JSON calls without a reservation', async () => {
		const reserve = vi.fn();
		const form = new FormData();
		form.set('purpose', 'user_data');
		const response = await providerBudgetFetch(async () => Response.json({ id: 'file-1' }), 'https://provider.test/files', { method: 'POST', body: form }, context, reserve);
		expect(await response.json()).toEqual({ id: 'file-1' });
		expect(reserve).not.toHaveBeenCalled();
	});
	/** Verifies the deadline abort and that a settled request cancels its long-lived timer. */
	it('aborts at the run deadline and clears its timer once the request settles', async () => {
		const timedOut = providerBudgetFetch((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))), 'https://provider.test/responses', { body: '{}' }, context, async () => ({ deadline: new Date(Date.now() + 20), async settle() {} }));
		await expect(timedOut).rejects.toThrow('deadline passed');
		const scheduled = vi.spyOn(globalThis, 'setTimeout');
		const cleared = vi.spyOn(globalThis, 'clearTimeout');
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		try {
			await providerBudgetFetch(async () => Response.json({}), 'https://provider.test/responses', { body: '{}' }, context, async () => ({ deadline: new Date(Date.now() + 86_400_000), async settle() {} }));
			const index = scheduled.mock.calls.findIndex(([, delay]) => typeof delay === 'number' && delay > 80_000_000);
			expect(index).toBeGreaterThanOrEqual(0);
			deadlineTimer = scheduled.mock.results[index]!.value as ReturnType<typeof setTimeout>;
			expect(cleared).toHaveBeenCalledWith(deadlineTimer);
		} finally {
			scheduled.mockRestore();
			cleared.mockRestore();
			if (deadlineTimer) clearTimeout(deadlineTimer);
		}
	});
	it('observes split SSE terminal usage without consuming or changing provider bytes', async () => {
		const body = 'data: {"type":"response.output_text.delta","delta":"hello"}\n\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":30,"output_tokens":4}}}\n\n';
		const bytes = new TextEncoder().encode(body);
		const results: AIProviderBudgetResult[] = [];
		const response = await providerBudgetFetch(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.slice(0, 37)); controller.enqueue(bytes.slice(37)); controller.close(); } }), { headers: { 'content-type': 'text/event-stream' } }), 'https://provider.test/responses', { body: '{}' }, context, async () => ({ async settle(result) { results.push(result); } }));
		expect(await response.text()).toBe(body);
		expect(results).toEqual([{ status: 200, uncertain: false, payload: { status: 'completed', usage: { input_tokens: 30, output_tokens: 4 } } }]);
	});
	it('reports transport cancellation and missing terminal usage as uncertain once', async () => {
		const results: AIProviderBudgetResult[] = [];
		await expect(providerBudgetFetch(async () => { throw new Error('network lost'); }, 'https://provider.test/responses', { body: '{}' }, context, async () => ({ async settle(result) { results.push(result); } }))).rejects.toThrow('network lost');
		expect(results).toEqual([{ status: null, payload: null, uncertain: true }]);
	});
	it('uses the actual wire model for pricing and releases an already-cancelled request without dispatch', async () => {
		let calls = 0;
		let model = '';
		const results: AIProviderBudgetResult[] = [];
		const controller = new AbortController();
		controller.abort(new Error('stopped'));
		await expect(providerBudgetFetch(async () => { calls++; return Response.json({}); }, 'https://provider.test/responses', { body: JSON.stringify({ model: 'gpt-6-astra' }), signal: controller.signal }, context, async input => { model = input.model; return { async settle(result) { results.push(result); throw new Error('Accounting unavailable during cancellation'); } }; }, () => undefined)).rejects.toThrow('stopped');
		expect(model).toBe('gpt-6-astra');
		expect(calls).toBe(0);
		expect(results[0]).toMatchObject({ status: 499, uncertain: false });
	});
	it('never dispatches a refused reservation', async () => {
		let calls = 0;
		await expect(providerBudgetFetch(async () => { calls++; return Response.json({}); }, 'https://provider.test/responses', { body: '{}' }, context, async () => { throw new Error('exhausted'); })).rejects.toThrow('exhausted');
		expect(calls).toBe(0);
	});
	it('retains a successful JSON result when settlement fails without repeating the provider', async () => {
		let calls = 0;
		const errors: unknown[] = [];
		const failure = Object.assign(new Error('Ledger lock timed out'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
		const response = await providerBudgetFetch(async () => { calls++; return Response.json({ usage: { input_tokens: 3, output_tokens: 2 }, output_text: 'Paid result' }); }, 'https://provider.test/responses', { body: '{}' }, context, async () => ({ async settle() { throw failure; } }), error => { errors.push(error); });
		expect(await response.json()).toMatchObject({ output_text: 'Paid result' });
		expect(calls).toBe(1);
		expect(errors).toEqual([failure]);
	});
	it('retains terminal SSE bytes when settlement fails and reports the bookkeeping failure once', async () => {
		const data = 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":2}}}\n\n';
		const errors: unknown[] = [];
		const response = await providerBudgetFetch(async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } }), 'https://provider.test/responses', { body: '{}' }, context, async () => ({ async settle() { throw new Error('Ledger lock timed out'); } }), error => { errors.push(error); });
		expect(await response.text()).toBe(data);
		expect(errors).toHaveLength(1);
	});
	it('keeps the original provider error when uncertain-hold settlement also fails', async () => {
		const original = new TypeError('Provider connection lost');
		const errors: unknown[] = [];
		await expect(providerBudgetFetch(async () => { throw original; }, 'https://provider.test/responses', { body: '{}' }, context, async () => ({ async settle() { throw new Error('Ledger unavailable'); } }), error => { errors.push(error); })).rejects.toBe(original);
		expect(errors).toHaveLength(1);
	});

});
import { readFileSync } from 'node:fs';
