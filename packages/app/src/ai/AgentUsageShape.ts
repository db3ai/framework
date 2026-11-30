import type { ModelProvider } from '@openai/agents';

type Details = Record<string, unknown> | Record<string, unknown>[] | undefined;

/** Keeps the numeric counts of a token-details record; providers may nest objects the SDK schema rejects. */
function numeric(details: unknown): Record<string, number> | undefined {
	if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
	return Object.fromEntries(Object.entries(details).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}

/** Normalizes one details field, which the SDK keeps as a record or a list of records. */
function details(value: Details): Details {
	if (value === undefined) return undefined;
	return Array.isArray(value) ? value.map(entry => numeric(entry) ?? {}) : numeric(value);
}

/**
 * Reduces usage token details to numbers so a new provider usage field never fails a model turn.
 * @param usage - Usage from a model response; changed in place.
 */
export function normalizeUsageShape(usage: unknown): void {
	if (!usage || typeof usage !== 'object') return;
	const target = usage as { inputTokensDetails?: Details; outputTokensDetails?: Details; requestUsageEntries?: unknown };
	for (const key of ['inputTokensDetails', 'outputTokensDetails'] as const) if (key in target) target[key] = details(target[key]);
	if (Array.isArray(target.requestUsageEntries)) for (const entry of target.requestUsageEntries) normalizeUsageShape(entry);
}

/**
 * Wraps a provider so every response's usage matches the SDK's numeric schema.
 * @param provider - Provider whose models are wrapped.
 * @returns Provider with the same retry advice and calls.
 */
export function withNumericUsage(provider: ModelProvider): ModelProvider {
	return {
		async getModel(name) {
			const model = await provider.getModel(name);
			return {
				async getResponse(request) {
					const response = await model.getResponse(request);
					normalizeUsageShape(response.usage);
					return response;
				},
				async *getStreamedResponse(request) {
					for await (const event of model.getStreamedResponse(request)) {
						if (event.type === 'response_done') normalizeUsageShape(event.response.usage);
						yield event;
					}
				},
				...(model.getRetryAdvice ? { getRetryAdvice: model.getRetryAdvice.bind(model) } : {}),
			};
		},
	};
}
