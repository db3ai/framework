import { app } from '../server/appContext';
import { aiExecutionContext } from './AiExecutionContext';
import { AIAllowanceExceededError } from './AIErrors';
import type { AICreditsOptions } from './contracts/AI';
import type { AIProviderBudgetHook } from './contracts/AIProviderBudget';
import { calculateAIRequestCostUSD } from './modelPricing';

/** Output a call may produce when the request sets no limit, for the worst-case hold. */
const DEFAULT_OUTPUT_TOKENS = 16_384;
/** A hold outlives its call long enough for the run's next call or final settlement to replace it. */
const HOLD_MS = 60 * 60 * 1000;
/** A run limit lowers a call's output ceiling, but never below this. */
const MIN_OUTPUT_TOKENS = 256;

/**
 * Holds credits before every provider call of an agent run that `AIOptions.credits` charges:
 * what the run has cost so far plus this call's worst case. Parallel runs then cannot all start
 * on the same last credits, and a run stops when its wallet cannot cover its next call.
 * With `maxPerRun`, a call's output ceiling is lowered to fit, and a run that has reached the
 * limit is refused. The run's final settlement, keyed the same, replaces the hold with the charge.
 */
export function creditsProviderBudget(options: AICreditsOptions): AIProviderBudgetHook {
	return async (input) => {
		const state = aiExecutionContext.getStore();
		const wallet = state?.creditWallet;
		// Calls a tool makes (generateText, images, embeddings) carry no root of their own; they belong to the run.
		const root = input.rootAiRequest?.id ?? state?.rootAiRequest?.id;
		if (!state || !wallet || !root) return null;
		const credits = app().billing.credits;
		const run = String(root);
		const requestedTier = tierOf(input.request.service_tier);
		// Saved costs include child requests and queue checkpoints. Add only the active attempt's
		// unrecorded model cost and uncertain dispatches that have no measured usage.
		const saved = (await app().ai.models.request.runCostSummary(run))?.totalCostUSD ?? 0;
		const checkpoint = Number(state.aiRequest?.knownCostUSD ?? state.aiRequest?.costUSD ?? 0);
		const unpublished = Math.max(0, (state.creditAttemptCostUSD ?? 0) - checkpoint);
		const spent = credits.forCost(wallet.bucket, (saved + unpublished + (state.creditUncertainCostUSD ?? 0)) * 100);
		const inputTokens = Math.ceil(JSON.stringify(input.request).length / 4);
		const field = Object.hasOwn(input.request, 'messages') ? 'max_completion_tokens' : 'max_output_tokens';
		const requested = field === 'max_completion_tokens' ? input.request.max_completion_tokens : input.request.max_output_tokens;
		let outputTokens = typeof requested === 'number' && requested > 0 ? requested : DEFAULT_OUTPUT_TOKENS;
		const callUSD = (tokens: number) => calculateAIRequestCostUSD(input.model, { inputTokens, outputTokens: tokens, ...(requestedTier ? { serviceTier: requestedTier } : {}) }) ?? 0;
		const cost = (tokens: number) => credits.forCost(wallet.bucket, callUSD(tokens) * 100);
		if (options.maxPerRun) {
			const room = options.maxPerRun - spent;
			while (outputTokens > MIN_OUTPUT_TOKENS && cost(outputTokens) > room) outputTokens = Math.max(MIN_OUTPUT_TOKENS, Math.floor(outputTokens / 2));
			if (room <= 0 || cost(outputTokens) > room) throw new AIAllowanceExceededError(`This AI run reached its limit of ${options.maxPerRun} credits.`);
		}
		// The call is held at this ceiling, so it is sent with it too and cannot produce more than was held.
		const generatesText = field === 'max_completion_tokens' || /\/responses$/.test(input.endpoint ?? '');
		const request = generatesText && outputTokens !== requested ? { ...input.request, [field]: outputTokens } : undefined;
		await credits.hold({ ...wallet, key: `ai-run:${run}`, credits: Math.max(1, spent + cost(outputTokens)), until: new Date(Date.now() + HOLD_MS) });
		const worstUSD = callUSD(outputTokens);
		return {
			...(request ? { request } : {}),
			settle: async (result) => {
				const usage = callUsage(result.payload);
				if (usage) {
					// Child services persist their own measurements before returning to the tool.
					if (input.aiRequest?.id && input.aiRequest.id !== state.aiRequest?.id) return;
					const serviceTier = tierOf(result.payload?.service_tier) ?? requestedTier;
					const costUSD = calculateAIRequestCostUSD(input.model, { ...usage, ...(serviceTier ? { serviceTier } : {}) }) ?? worstUSD;
					state.creditAttemptCostUSD = (state.creditAttemptCostUSD ?? 0) + costUSD;
				} else if (result.status === null || result.uncertain) {
					state.creditUncertainCostUSD = (state.creditUncertainCostUSD ?? 0) + worstUSD;
				}
			},
		};
	};
}

/** Token counts a Responses or Chat Completions result reports, or null when it reports none. */
function callUsage(payload: Record<string, unknown> | null): { inputTokens: number; outputTokens: number; cachedTokens: number } | null {
	const usage = payload?.usage as Record<string, unknown> | undefined;
	if (!usage || typeof usage !== 'object') return null;
	const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
	const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
	const details = (usage.input_tokens_details ?? usage.prompt_tokens_details) as Record<string, unknown> | undefined;
	return { inputTokens, outputTokens, cachedTokens: Number(details?.cached_tokens ?? 0) };
}

/** A priced service tier named by a request or response; `auto` and `default` are Standard. */
function tierOf(value: unknown): string | undefined {
	return typeof value === 'string' && value !== 'auto' && value !== 'default' ? value : undefined;
}
