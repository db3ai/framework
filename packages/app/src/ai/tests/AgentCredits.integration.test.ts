import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '@db3.ai/app/server';
import { AgentRunJob, AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation, registerQueuedAgent } from '@db3.ai/app/ai';
import { FailedJob, QueuedJob } from '@db3.ai/app/queue';
import { BillingCreditsExhaustedError, billingModels, parseBillingConfig, type BillingProviderEvent } from '@db3.ai/app/billing';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { HelpAgent } from '../examples/HelpAgent';
import { aiExecutionContext } from '../AiExecutionContext';
import { creditsProviderBudget } from '../creditsProviderBudget';
import type { AgentPersistenceState } from '../contracts/Agent';
import type { AIProviderBudgetInput } from '../contracts/AIProviderBudget';
import { Conversation } from '../examples/Conversation';
import { billingConfigJson } from '../../billing/tests/support/billingConfigJson';
import { FakeBillingProvider } from '../../billing/tests/support/FakeBillingProvider';

let database: GeneratedTestDatabase;
let application: App;
let storageRoot: string;
let provider: FakeBillingProvider;
let events = 0;
const fetch = vi.fn<typeof globalThis.fetch>();

/** One completed Responses API stream that answers with `text`, priced as gpt-6-sol. */
function answer(text: string): Response {
	const item = { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
	const response = { id: `resp_${text.length}`, object: 'response', created_at: 1, model: 'gpt-6-sol', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
	const sse = [
		{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
		{ type: 'response.output_item.added', output_index: 0, item },
		{ type: 'response.output_text.delta', item_id: 'msg_test', output_index: 0, content_index: 0, delta: text },
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response },
	];
	return new Response(sse.map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** A help agent on a priced model whose runs are charged to its scope. */
class PricedHelpAgent extends HelpAgent {
	protected override readonly model = 'gpt-6-sol';
}

/** Credits available in an owner's own wallet. */
async function balance(ownerId: string, wallet?: string): Promise<number> {
	return (await application.billing.credits.balance({ ownerId, bucket: 'ai', ...(wallet ? { wallet } : {}) })).available;
}

/** Saves a card for `ownerId` and buys the 1,000-credit pack. */
async function buyCredits(ownerId: string) {
	await application.billing.cardSetupUrl({ ownerId, name: 'Org', email: 'o@example.test', returnUrl: 'https://cloud.test/billing' });
	const customerId = `cus_${provider.calls.filter(call => call.method === 'createCustomer').at(-1)!.input.accountId}`;
	const event: BillingProviderEvent = { eventId: `evt_${++events}`, type: 'card.saved', customerId, card: { brand: 'visa', last4: '4242', fingerprint: 'fp_1', country: 'GB', expMonth: 12, expYear: 2030 } };
	await application.billing.handleWebhook(Buffer.from(JSON.stringify(event)), 'ok');
	await application.billing.credits.buy({ ownerId, bucket: 'ai', pack: 'ai-10' });
}

beforeAll(async () => {
	vi.stubEnv('OPENAI_AGENTS_TRACING_DISABLED', 'true');
	database = await createGeneratedTestDatabase('ai_credits');
	storageRoot = await mkdtemp(join(tmpdir(), 'db3-ai-credits-'));
	provider = new FakeBillingProvider();
	application = new App({
		db: database.db,
		ai: { apiKey: 'synthetic-test-key', model: 'gpt-6-sol', fetch, models: { conversation: Conversation }, credits: { bucket: 'ai', maxPerRun: 15, wallet: scope => scope.startsWith('site:') ? { ownerId: 'org_sites', wallet: scope } : { ownerId: scope } } },
		billing: { provider, config: parseBillingConfig(billingConfigJson) },
		queue: { driver: 'database', queueMonitor: false },
		storage: { disks: { local: { driver: 'local', root: storageRoot } } },
	});
	await application.db.install(Conversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation, QueuedJob, FailedJob, ...billingModels);
	application.queue.registerJob(AgentRunJob);
	registerQueuedAgent('PricedHelpAgent', PricedHelpAgent);
	await application.storage.put('help.md', 'Change your password on the settings page.');
});

beforeEach(() => { fetch.mockReset(); });

afterAll(async () => {
	try { await application?.close(); } finally {
		await database?.destroy();
		if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
});

describe('agent runs spend billing credits', () => {
	it('refuses to start a run for an owner with no credits, before any provider call', async () => {
		await expect(new PricedHelpAgent({ user: 'ada', scope: 'org_empty', guidePath: 'help.md' }).run('Help.')).rejects.toBeInstanceOf(BillingCreditsExhaustedError);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('charges a finished run its provider cost as credits, once, under the agent name', async () => {
		await buyCredits('org_paid');
		fetch.mockResolvedValueOnce(answer('Use the settings page.'));
		const result = await new PricedHelpAgent({ user: 'ada', scope: 'org_paid', guidePath: 'help.md' }).run('Help.');
		const cost = (await AiRequest.runCostSummary(result.aiRequestId!))!.totalCostUSD;
		const credits = application.billing.credits.forCost('ai', cost * 100);
		expect(credits).toBeGreaterThan(0);
		expect(result.creditCost).toBe(credits);
		expect(await balance('org_paid')).toBe(1000 - credits);
		expect(await application.billing.credits.usage('org_paid')).toEqual([{ wallet: null, bucket: 'ai', source: 'PricedHelpAgent', credits }]);
	});

	it('runs for a complimentary owner with no credits and still records what it spent', async () => {
		await application.billing.setComplimentary({ ownerId: 'org_free', complimentary: true });
		fetch.mockResolvedValueOnce(answer('Done.'));
		const result = await new PricedHelpAgent({ user: 'ada', scope: 'org_free', guidePath: 'help.md' }).run('Help.');
		expect(result.creditCost).toBeGreaterThan(0);
		expect(await balance('org_free')).toBe(-result.creditCost!);
	});

	it('charges what a failed run already cost', async () => {
		await buyCredits('org_failed');
		fetch.mockResolvedValueOnce(answer('')).mockRejectedValue(new Error('Provider went away.'));
		/** Fails after its first provider response was recorded. */
		class FailingAgent extends PricedHelpAgent {
			protected override creditSource() { return 'help'; }
			protected override async afterFinalOutput(): Promise<never> { throw new Error('Could not save the answer.'); }
		}
		await expect(new FailingAgent({ user: 'ada', scope: 'org_failed', guidePath: 'help.md' }).run('Help.')).rejects.toThrow();
		const [usage] = await application.billing.credits.usage('org_failed');
		expect(usage).toMatchObject({ bucket: 'ai', source: 'help' });
		expect(usage!.credits).toBeGreaterThan(0);
	});

	it('lets cleanup start after the credits ran out, and still charges it', async () => {
		/** Cleans up after a run that used the last credits. */
		class CleanupAgent extends PricedHelpAgent {
			protected override startsWithoutCredits() { return true; }
		}
		fetch.mockResolvedValueOnce(answer('Cleaned up.'));
		const result = await new CleanupAgent({ user: 'ada', scope: 'org_cleanup', guidePath: 'help.md' }).run('Clean up.');
		expect(result.creditCost).toBeGreaterThan(0);
		expect(await balance('org_cleanup')).toBe(-result.creditCost!);
	});

	it('queues only while credits are left, yet a repeated submission still returns its accepted run', async () => {
		await buyCredits('org_queue');
		const agent = () => new PricedHelpAgent({ user: 'ada', scope: 'org_queue', guidePath: 'help.md' });
		const accepted = await agent().queue('Help.', { idempotencyKey: 'submission-1' });
		await application.billing.credits.spend({ ownerId: 'org_queue', bucket: 'ai', credits: 1000, key: 'all-of-it', source: 'other' });
		expect((await agent().queue('Help.', { idempotencyKey: 'submission-1' })).conversationId).toBe(accepted.conversationId);
		await expect(agent().queue('Help again.', { idempotencyKey: 'submission-2' })).rejects.toBeInstanceOf(BillingCreditsExhaustedError);
	});

	it('charges a scope to the owner and wallet the app maps it to', async () => {
		await application.billing.credits.grant({ ownerId: 'org_sites', wallet: 'site:1', bucket: 'ai', credits: 500, key: 'site-1-plan', source: 'plan' });
		fetch.mockResolvedValueOnce(answer('Done.'));
		const result = await new PricedHelpAgent({ user: 'ada', scope: 'site:1', guidePath: 'help.md' }).run('Help.');
		expect(await balance('org_sites', 'site:1')).toBe(500 - result.creditCost!);
		expect(await balance('org_sites')).toBe(0);
		await expect(new PricedHelpAgent({ user: 'ada', scope: 'site:2', guidePath: 'help.md' }).run('Help.')).rejects.toMatchObject({ ownerId: 'org_sites', wallet: 'site:2' });
	});

	it('holds what a run may cost while it calls the provider, within its run limit', async () => {
		await buyCredits('org_hold');
		let during: { held: number } | null = null;
		let sent: Record<string, unknown> | null = null;
		fetch.mockImplementationOnce(async (_url, init) => {
			sent = JSON.parse(String(init!.body));
			during = await application.billing.credits.balance({ ownerId: 'org_hold', bucket: 'ai' });
			return answer('Done.');
		});
		const result = await new PricedHelpAgent({ user: 'ada', scope: 'org_hold', guidePath: 'help.md' }).run('Help.');
		expect(during!.held).toBeGreaterThan(0);
		expect(during!.held).toBeLessThanOrEqual(15);
		expect(sent!.max_output_tokens).toBe(8192);
		expect(await application.billing.credits.balance({ ownerId: 'org_hold', bucket: 'ai' })).toMatchObject({ held: 0, available: 1000 - result.creditCost! });
	});

	it('counts the calls an attempt already made when it holds for the next one', async () => {
		await buyCredits('org_calls');
		const budget = creditsProviderBudget({ bucket: 'ai' });
		const state = { creditWallet: { ownerId: 'org_calls', bucket: 'ai' } } as AgentPersistenceState;
		const input = { provider: 'openai', model: 'gpt-6-sol', endpoint: '/v1/responses', operation: 'agents.run.attempt', aiRequest: null, rootAiRequest: { id: 'run_calls' }, request: { model: 'gpt-6-sol', input: 'Hi', max_output_tokens: 1000 } } as unknown as AIProviderBudgetInput;
		const held = async () => (await application.billing.credits.balance({ ownerId: 'org_calls', bucket: 'ai' })).held;
		await aiExecutionContext.run(state, async () => {
			const first = await budget(input);
			const before = await held();
			// The attempt's usage is saved only when it ends, so the hook adds up the calls it has seen.
			await first!.settle({ status: 200, payload: { usage: { input_tokens: 20_000, output_tokens: 10_000 } }, uncertain: false });
			await budget(input);
			expect(await held()).toBeGreaterThan(before);
		});
	});

	it('sends each call with the output ceiling it held, prices its tier, and budgets calls a tool makes', async () => {
		await buyCredits('org_ceiling');
		const budget = creditsProviderBudget({ bucket: 'ai' });
		const state = { creditWallet: { ownerId: 'org_ceiling', bucket: 'ai' }, rootAiRequest: { id: 'run_ceiling' } } as unknown as AgentPersistenceState;
		const call = (request: Record<string, unknown>, root: { id: string } | null = { id: 'run_ceiling' }) => ({ provider: 'openai', model: 'gpt-6-sol', endpoint: '/v1/responses', operation: 'agents.run.attempt', aiRequest: null, rootAiRequest: root, request: { model: 'gpt-6-sol', input: 'Hi', ...request } }) as unknown as AIProviderBudgetInput;
		const held = async () => (await application.billing.credits.balance({ ownerId: 'org_ceiling', bucket: 'ai' })).held;
		await aiExecutionContext.run(state, async () => {
			expect((await budget(call({})))!.request).toMatchObject({ max_output_tokens: 16_384 });
			const standard = await held();
			await budget(call({ service_tier: 'priority' }));
			expect(await held()).toBeGreaterThan(standard);
			// generateText inside a tool has no root of its own; it is held under the run.
			expect(await budget(call({}, null))).not.toBeNull();
		});
	});

	it('stops before the provider when the wallet cannot cover the next call', async () => {
		await application.billing.credits.grant({ ownerId: 'org_low', bucket: 'ai', credits: 3, key: 'low', source: 'coupon' });
		const errors: Array<{ code?: string; message: string }> = [];
		const agent = new PricedHelpAgent({ user: 'ada', scope: 'org_low', guidePath: 'help.md' });
		expect(await agent.stream('Help.', event => { if (event.type === 'run.error') errors.push(event.error); })).toBeNull();
		expect(errors).toMatchObject([{ code: 'credits_exhausted', message: expect.stringContaining('Not enough ai credits') }]);
		expect(fetch).not.toHaveBeenCalled();
		expect(await application.billing.credits.balance({ ownerId: 'org_low', bucket: 'ai' })).toMatchObject({ available: 3, held: 0 });
	});

	it('keeps paid tool requests in the active attempt and scope before they reach the provider', async () => {
		const request = new AiRequest({ user: 'ada', scope: 'org_tool', id: 'attempt' });
		const state = { aiRequest: request, creditWallet: { ownerId: 'org_tool', bucket: 'ai' } } as AgentPersistenceState;
		await aiExecutionContext.run(state, async () => {
			for (const options of [{ user: 'another_actor' }, { scope: 'another_scope' }, { parentAiRequest: 'another_attempt' }, { saveAiResponse: false }]) {
				await expect(application.ai.generateText({ input: 'Read owned data.', instructions: '' }, options))
					.rejects.toMatchObject({ code: 'ai_request_unavailable' });
			}
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('spends nothing for an agent that charges its own work', async () => {
		await buyCredits('org_self');
		/** Charges its own work, such as only when the outcome is the customer's. */
		class SelfChargingAgent extends PricedHelpAgent {
			protected override creditSource() { return null; }
		}
		fetch.mockResolvedValueOnce(answer('Done.'));
		const result = await new SelfChargingAgent({ user: 'ada', scope: 'org_self', guidePath: 'help.md' }).run('Help.');
		expect(result.creditCost).toBeNull();
		expect(await balance('org_self')).toBe(1000);
	});
});
