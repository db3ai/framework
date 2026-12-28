import type { Runner, RunStreamEvent } from '@openai/agents';
import type { AgentEventSink, AgentStreamEvent } from './contracts/Agent';

type ToolEventWrite = { committed: Promise<AgentStreamEvent | null>; delivered: Promise<void> };
type SdkToolCall = { type?: string; callId?: string; call_id?: string; id?: string; name?: string };
type NativeToolOutput = { promise: Promise<void>; resolve(): void; reject(error: unknown): void };

/**
 * Records each SDK tool lifecycle independently of the parallel batch. Both SDK
 * hooks and replayed run items share one call identity and one awaited write.
 * Persistence failures abort this execution; listeners never leak rejections.
 */
export class AgentToolEvents {
	readonly #writes = new Map<string, ToolEventWrite>();
	readonly #nativeToolOutputs = new Map<string, NativeToolOutput>();
	readonly #stop = new AbortController();
	#closed = false;

	/** Uses the existing normalizers, persistence and stream sink for every tool. */
	constructor(readonly runner: Runner, readonly normalize: { calling(item: unknown): Promise<AgentStreamEvent | null>; output(item: unknown): Promise<AgentStreamEvent | null>; rawItem?(event: RunStreamEvent): { phase: 'calling' | 'output'; item: unknown } | null }, readonly emit: AgentEventSink) {
		runner.on('agent_tool_start', this.#start);
		runner.on('agent_tool_end', this.#end);
	}

	/** Stops this provider when a hook's asynchronous durable write fails. */
	get signal(): AbortSignal { return this.#stop.signal; }

	/** Waits for the same durable call record used by the normal SDK lifecycle events. */
	async admitCall(rawItem: unknown): Promise<void> {
		if (this.#closed) throw new Error('The tool execution has already closed.');
		await this.#record('calling', { rawItem }).committed;
	}

	/** Commits a provider-side result before the runner can start tools from the same response. */
	async checkpointOutput(rawItem: unknown): Promise<void> {
		if (this.#closed) throw new Error('The tool execution has already closed.');
		await this.#record('output', { rawItem }).committed;
	}

	/** Waits for the prior model turn's committed calls and results before the next dispatch. */
	async checkpoint(): Promise<void> {
		await Promise.all([
			...[...this.#writes.values()].map(write => write.committed),
			...[...this.#nativeToolOutputs.values()].map(output => output.promise),
		]);
	}

	/** Receives SDK start notifications without depending on stream batch delivery. */
	readonly #start = (_context: unknown, _agent: unknown, _tool: unknown, details: { toolCall: unknown }): void => {
		if (this.#closed) return;
		void this.#record('calling', { rawItem: details.toolCall }).delivered.catch(() => undefined);
	};

	/** Receives final, guardrail-processed output as soon as each tool returns. */
	readonly #end = (_context: unknown, _agent: unknown, _tool: unknown, output: unknown, details: { toolCall: unknown }): void => {
		if (this.#closed) return;
		const raw = details.toolCall as SdkToolCall | undefined;
		if (raw?.type === 'apply_patch_call' || raw?.type === 'shell_call') {
			// Canonical native results also carry the edit status or command output budget.
			const id = toolCallKey(raw);
			if (!this.#writes.has(`output:${id}`) && !this.#nativeToolOutputs.has(id)) {
				let resolve!: () => void;
				let reject!: (error: unknown) => void;
				const promise = new Promise<void>((complete, fail) => { resolve = complete; reject = fail; });
				void promise.catch(() => undefined);
				this.#nativeToolOutputs.set(id, { promise, resolve, reject });
			}
			return;
		}
		void this.#record('output', { rawItem: details.toolCall, output }).delivered.catch(() => undefined);
	};

	/** Deduplicates the SDK's later batch items against the same lifecycle writes. */
	async consume(event: RunStreamEvent): Promise<boolean> {
		const raw = this.normalize.rawItem?.(event);
		if (raw) { await this.#record(raw.phase, raw.item).delivered; return true; }
		if (event.type !== 'run_item_stream_event') return false;
		if (event.name === 'tool_called' || event.name === 'tool_search_called') {
			await this.#record('calling', event.item).delivered; return true;
		}
		if (event.name === 'tool_output' || event.name === 'tool_search_output_created') {
			await this.#record('output', event.item).delivered; return true;
		}
		return false;
	}

	/** Waits for all observed tool output before declaring the provider run complete. */
	async drain(): Promise<void> { await Promise.all([...this.#writes.values()].map(write => write.delivered)); }

	/** Detaches SDK listeners and drains existing writes even after an aborted run. */
	async close(): Promise<void> {
		this.#closed = true;
		this.runner.off('agent_tool_start', this.#start);
		this.runner.off('agent_tool_end', this.#end);
		for (const pending of this.#nativeToolOutputs.values()) pending.resolve();
		this.#nativeToolOutputs.clear();
		await Promise.allSettled([...this.#writes.values()].map(write => write.delivered));
	}

	/** Orders each tool's start before its result without serializing unrelated tools. */
	#record(phase: 'calling' | 'output', item: unknown): ToolEventWrite {
		const raw = (item as { rawItem?: SdkToolCall }).rawItem;
		const id = toolCallKey(raw);
		const key = `${phase}:${id}`;
		const existing = this.#writes.get(key);
		if (existing) return existing;
		// Rejected or guarded calls can deliver output without a start hook. A late
		// batch start must never replace their already recorded terminal state.
		if (phase === 'calling' && this.#writes.has(`output:${id}`)) return this.#writes.get(`output:${id}`)!;
		const start = phase === 'output' ? this.#writes.get(`calling:${id}`) : undefined;
		const committed = Promise.resolve().then(async () => {
			await start?.committed;
			this.#stop.signal.throwIfAborted();
			return this.normalize[phase](item);
		});
		const delivered = committed.then(async event => {
			await start?.delivered;
			if (event) await this.emit(event);
		});
		const write = { committed, delivered };
		this.#writes.set(key, write);
		if (phase === 'output' && (raw?.type === 'apply_patch_call_output' || raw?.type === 'shell_call_output')) {
			const pending = this.#nativeToolOutputs.get(id);
			if (pending) {
				this.#nativeToolOutputs.delete(id);
				void committed.then(() => pending.resolve(), pending.reject);
			}
		}
		void delivered.catch(error => this.#stop.abort(error));
		return write;
	}
}

/** Selects the provider correlation key from either SDK tool event shape. */
function toolCallKey(raw: SdkToolCall | undefined): string {
	return raw?.callId ?? raw?.call_id ?? raw?.id ?? raw?.name ?? 'unknown_tool';
}
