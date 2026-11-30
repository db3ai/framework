import { describe, expect, it } from 'vitest';
import { Agent, Runner, type Model, type ModelProvider, type ModelResponse, type StreamEvent } from '@openai/agents';
import { withNumericUsage } from '../AgentUsageShape';

/** Usage as gpt-6.2 reports it: a nested object inside the input token details. */
function usage() {
	const inputTokensDetails = { cached_tokens: 0, cache_write_tokens_details: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
	return { requests: 1, inputTokens: 12, outputTokens: 3, totalTokens: 15, inputTokensDetails, outputTokensDetails: { reasoning_tokens: 0 },
		requestUsageEntries: [{ inputTokens: 12, outputTokens: 3, totalTokens: 15, inputTokensDetails, outputTokensDetails: { reasoning_tokens: 0 } }] };
}

/** A provider whose single model answers "done" with that usage. */
const provider: ModelProvider = {
	async getModel(): Promise<Model> {
		const output = [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }] as ModelResponse['output'];
		return {
			async getResponse() { return { output, usage: usage(), responseId: 'r1' } as unknown as ModelResponse; },
			async *getStreamedResponse() {
				yield { type: 'response_done', response: { id: 'r1', output, usage: usage() } } as unknown as StreamEvent;
			},
		};
	},
};

/** Streams one turn through the real SDK runner. */
async function stream(modelProvider: ModelProvider) {
	const result = await new Runner({ modelProvider, tracingDisabled: true }).run(new Agent({ name: 'usage' }), 'hi', { stream: true });
	for await (const _event of result) { /* drain */ }
	await result.completed;
	if (result.error) throw result.error;
	return result.finalOutput;
}

describe('withNumericUsage', () => {
	it('reproduces the SDK rejecting nested usage details', async () => {
		await expect(stream(provider)).rejects.toThrow(/cache_write_tokens_details/);
	});

	it('lets a turn with nested usage details finish and keeps the numeric counts', async () => {
		expect(await stream(withNumericUsage(provider))).toBe('done');
		const response = await (await withNumericUsage(provider).getModel('m')).getResponse({} as never);
		expect(response.usage.inputTokensDetails).toEqual({ cached_tokens: 0 });
		expect((response.usage as unknown as ReturnType<typeof usage>).requestUsageEntries[0].inputTokensDetails).toEqual({ cached_tokens: 0 });
	});
});
