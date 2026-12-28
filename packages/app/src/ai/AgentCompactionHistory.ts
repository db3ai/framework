import { createHash } from 'node:crypto';
import { Usage, type AgentInputItem, type ModelProvider, type ModelRequest, type ModelResponse } from '@openai/agents';
import type { AIProviderAttempt } from './AIProviders';
import { AI_PROVIDER } from './contracts/AI';
import { AIContextLimitError, isOpenAIContextLimitError } from './OpenAIProviderError';

/** Identifies the direct Responses account that can read a native checkpoint. */
export function compactionAccount(attempt: AIProviderAttempt): string | null {
	if (attempt.provider !== AI_PROVIDER.openai || !attempt.supportsResponsesApi) return null;
	return createHash('sha256').update(JSON.stringify([attempt.baseUrl, attempt.apiKey])).digest('hex');
}

/** Identifies the configured Responses connection and model that own a native tool receipt. */
export function hostedToolAccount(attempt: AIProviderAttempt): string | undefined {
	if (!attempt.supportsResponsesApi) return undefined;
	return createHash('sha256').update(JSON.stringify([attempt.provider, attempt.baseUrl, attempt.apiKey, attempt.model])).digest('hex');
}

/** Durable usage callbacks around the SDK model request boundary. */
export interface ProviderUsageCheckpoint {
	/** Opens a new model request before it can reach the provider. */
	beforeRequest(): Promise<void>;
	/** Records the completed response before the SDK can run its application tools. */
	received(response: ModelResponse): Promise<void>;
}

/**
 * Preserves native compaction items that the SDK currently omits from RunResult.history.
 * Adapts the public model boundary without mutating SDK state. Observation happens
 * before the runner can start another call, independently of the stream consumer.
 */
export class AgentCompactionHistory {
	#inputLength = 0;
	#checkpoint: { item: AgentInputItem; through: number } | null = null;

	/** Adapts context and checkpoints durable model outputs before the runner dispatches local tools. */
	provider(provider: ModelProvider, usage?: ProviderUsageCheckpoint, checkpointOutput?: (output: AgentInputItem[]) => Promise<void>): ModelProvider {
		const history = this;
		return {
			/** Resolves the real provider model, retaining its cancellation and retry behavior. */
			async getModel(name) {
				const model = await provider.getModel(name);
				return {
					/** Preserves the same continuation semantics for non-streamed provider calls. */
					async getResponse(request) {
						await usage?.beforeRequest();
						const response = await model.getResponse(history.#request(request));
						history.#observe(response.output);
						await usage?.received(response);
						await checkpointOutput?.(response.output);
						return response;
					},
					/** Observes opaque output before yielding it to the SDK's tool loop. */
					async *getStreamedResponse(request) {
						await usage?.beforeRequest();
						for await (const event of model.getStreamedResponse(history.#request(request))) {
							if (event.type === 'response_done') {
								if (isOpenAIContextLimitError(event.response.providerData)) {
									// The runner books usage on this event before acting on its output.
									yield { ...event, response: { ...event.response, output: [] } };
									throw new AIContextLimitError();
								}
								history.#observe(event.response.output);
								await usage?.received({ ...event.response, responseId: event.response.id, usage: Usage.fromJSON(event.response.usage) });
								await checkpointOutput?.(event.response.output);
							}
							yield event;
						}
					},
					...(model.getRetryAdvice ? { getRetryAdvice: model.getRetryAdvice.bind(model) } : {}),
				};
			},
		};
	}

	/** Records the SDK boundary and requests reasoning that can survive stateless continuation. */
	#request(request: ModelRequest): ModelRequest {
		const input = typeof request.input === 'string' ? [{ role: 'user' as const, content: request.input }] : request.input;
		this.#inputLength = input.length;
		const continuation = this.continuation(input);
		if (!request.modelSettings.contextManagement?.length && !continuation.some(item => item.type === 'compaction')) {
			return { ...request, input: continuation };
		}
		const providerData = request.modelSettings.providerData ?? {};
		const include = Array.isArray(providerData.include) ? providerData.include : [];
		return {
			...request,
			input: continuation,
			modelSettings: { ...request.modelSettings, providerData: { ...providerData, include: [...new Set([...include, 'reasoning.encrypted_content'])] } },
		};
	}

	/** Retains the latest opaque provider item unchanged for this model run. */
	#observe(output: AgentInputItem[]): void {
		const item = [...output].reverse().find(item => item.type === 'compaction');
		if (item) this.#checkpoint = { item, through: this.#inputLength };
	}

	/** Keeps compacting-response outputs and later tool results, preserving pending call/result pairs. */
	continuation(input: AgentInputItem[]): AgentInputItem[] {
		if (!this.#checkpoint) return input;
		return [this.#checkpoint.item, ...input.slice(this.#checkpoint.through).filter(item => item.type !== 'compaction')];
	}
}
