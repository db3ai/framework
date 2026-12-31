import { ActiveRecord } from '@db3.ai/app/db';
import { agentAdmission } from './agentAdmission';
import type { AgentQueueOptions } from './contracts/AgentStreamingOptions';
import { AgentStreamRecorder } from './AgentStreamRecorder';
import { AgentConversationReadError } from './AgentConversations';
import { AgentCompactionHistory, compactionAccount, hostedToolAccount, type ProviderUsageCheckpoint } from './AgentCompactionHistory';
import { decodeHostedAgentImage, matchesHostedImage, maximumHostedImageReplayBytes, readHostedImageReceipt, type HostedImageReceipt } from './hostedImage';
import { AgentToolEvents } from './AgentToolEvents';
import { AIProviderRetryError } from './AIProviderRetryError';
import { AIProviderBudgetDeniedError } from './AIProviderBudgetDeniedError';
import { AIProviderStoppedError } from './AIProviderStoppedError';
import { AIProviderTimeoutError } from './AIProviderTimeoutError';
import { aiExecutionContext } from './AiExecutionContext';
import { Agent as SdkAgent, Runner, Usage, generateTraceId, type AgentInputItem, type AgentOutputType, type ApplyPatchCallItem, type FunctionCallItem, type FunctionCallResultItem, type ShellCallItem, type ShellCallResultItem, type ModelRequest, type ModelResponse, type ModelSettings, type RunStreamEvent } from '@openai/agents';
import { JobRunStoppedError, QueueTerminalError, isQueueRetryLaterError } from '@db3.ai/app/queue';
import type * as queue from '@db3.ai/app/queue';
import type { Serializable, SerializedValueEnvelope } from '@db3.ai/app/serialization';
import { agentMarkdownWithCitations, normalizedAgentCitations, type AgentCitation } from '@db3.ai/pure';
import { app } from '../server/appContext';
import { agentFileIds, agentUserContent, assertAgentFiles, attachedFileIds, resolveAgentFiles, savedAgentFiles, sendsProviderFiles, type AgentUserContent } from './agentFiles';
import { attachedRowsTool } from './attachedRowsTool';
import { viewInstructions } from './agentViews';
import type { AgentViewKind } from './contracts/AgentViewKind';
import { AiConversation } from './AiConversation';
import { AI_MESSAGE_ROLE, AI_MESSAGE_TOOL_STATE, AiMessage, type AiMessageToolState } from './AiMessage';
import { AI_REQUEST_STATUS, AiRequest } from './AiRequest';
import { AI_PROVIDER, AIQuotaDeferredError, AIRateLimitDeferredError, isFailoverableFailure, openAIProviderError, responsesRateLimitEndpoint, simulatedProviderOutage, type AIProviderAttempt, type AIProviderAttemptFailure, type AIProviderSelection, type AIRateLimitLease } from './index';
import { AIAllowanceExceededError } from './AIErrors.js';
import { AIContextLimitError, AI_CONTEXT_LIMIT_EXCEEDED, isOpenAIContextLimitError } from './OpenAIProviderError';
import { BillingCreditsExhaustedError } from '@db3.ai/app/billing';
import type { AIUsageCharge } from './contracts/AI';
import { estimateTokensFromText } from './Estimates.js';
import type { AIServiceTier } from './contracts/AIServiceTier';
import { assertAIServiceTier, effectiveAIServiceTier } from './aiServiceTier';
import { calculateAIHostedToolCost, calculateAIRequestCostUSD, calculateAIRequestEntriesCostUSD, combineAIRequestCostUSD, type AIRequestCostUsageEntry } from './modelPricing.js';
import type { ProviderReportedCostSummary } from './ProviderCosts.js';
import { AgentRunJob } from './AgentRunJob.js';
import { withoutOpenAIQuotaRetryMetadata } from './OpenAIQuotaRetry.js';
import { agentCitationFromStreamRecord, agentCitationsFromFinalModelResponse, rememberAgentCitation } from './agentCitations.js';
import { serializeQueuedAgent } from './registry.js';
import { AgentInterruptedError } from './AgentInterruptedError';
import { normalizeAgentToolResult } from './toolHelpers.js';
import { listMemories, memoryInstructions, memoryTools } from './agentMemory.js';
import { skillInstructions, skillTools, type AgentSkill } from './skills/agentSkills.js';
import { NOTIFY_USER_INSTRUCTIONS, notifyUserTool } from './agentNotifyTool.js';
import { listConversations, pastConversationsInstructions, pastConversationTools, summarizeConversation, type ConversationFamily } from './pastConversations.js';
import { INTERRUPTED_TOOL_CALL_MESSAGE, unresolvedToolCallIds } from './toolCallRecovery.js';
import type * as agent from './contracts/Agent';
import type { AgentSteeringMessage } from './contracts/AgentConversationStream';

/**
 * Fully prepared run inputs and persistence state ready for SDK execution.
 */
interface PreparedAgentRun {
	/** Tier captured at admission and retained by queued runs. */
	serviceTier: AIServiceTier;
	/** User-visible task message supplied to the agent. */
	message: string;

	/** Media file ids of files attached to the message. */
	files: string[];

	/** Provider model selected for this run. */
	model: string;

	/** Trace id used to correlate persisted events and provider tracing. */
	traceId: string;

	/** Previous provider input items from the current conversation before this run. */
	previousMessages: agent.AgentModelInput;

	/** Master application-owned SDK invocation used throughout this prepared run. */
	invocation: PreparedAgentInvocation;

	/** Persisted conversation, request, and per-run state. */
	state: agent.AgentPersistenceState;
}

/**
 * Application-owned values used to create an Agents SDK model invocation.
 *
 * Live execution and request previews share this shape so instructions, input,
 * tools, output type, and model settings cannot drift between the two paths.
 */
interface PreparedAgentInvocation {
	/** Complete system instructions for the model turn. */
	instructions: string;

	/** Complete provider input, including previous messages when present. */
	input: agent.AgentModelInput;

	/** Model settings supplied to the Agents SDK Runner. */
	modelSettings: ModelSettings;

	/** Structured output definition, or null for normal text output. */
	outputType: AgentOutputType | null;

	/** Executable tools configured on the SDK Agent. */
	tools: agent.AgentTool[];

	/** Frontend-safe metadata derived from the executable tools. */
	toolDefinitions: agent.AgentToolDefinition[];
}

/**
 * Context passed into the complete provider-input builder.
 */
export interface AgentInputContext {
	/** Current user or system task message. */
	message: string;
	files?: string[];

	/** Previous provider-compatible input items in conversation order. */
	previousMessages: agent.AgentModelInput;
}

/**
 * Fluent input payload stored until a stream or queue run starts.
 */
interface AgentRunInputPayload {
	/** User or system task message to run next. */
	message: string;

	/** Media file ids of files attached to the message. */
	files: string[];
}

/**
 * Resolved live-stream arguments after applying fluent input shortcuts.
 */
interface ResolvedStreamInput {
	/** Message that should be persisted and sent to the model. */
	message: string;

	/** Event sink used to emit normalized stream events. */
	emit: agent.AgentEventSink;
}

/**
 * Resolved queue arguments after applying fluent input shortcuts.
 */
interface ResolvedQueueInput {
	/** Message that should be persisted and sent to the queued run. */
	message: string;

	/** Queue dispatch options supplied by the caller. */
	options: AgentQueueOptions;
}

/**
 * Shared persisted Agents SDK runtime for interactive and queued application agents.
 */
export abstract class Agent<TContext extends agent.BaseAgentContext = agent.BaseAgentContext> implements Serializable<TContext> {
	/** Maximum model turns per run; null lets the agent finish without a turn ceiling. */
	protected readonly maxTurns: number | null = 8;
	/**
	 * For agents a person chats with: the last of `maxTurns` asks the model to stop and say
	 * where it got to, and a run that still calls a tool ends with a short report the person
	 * can continue from. Off, reaching `maxTurns` rejects with `Max turns (N) exceeded`, which
	 * suits background agents whose work is saved by a tool or a structured output.
	 */
	protected readonly reportAtTurnLimit: boolean = false;
	/**
	 * Seconds the agent may work with tools without telling the person anything; the next
	 * model call is then asked for a short progress update first. Null never asks.
	 */
	protected readonly progressUpdateSeconds: number | null = null;
	protected readonly maxPreviousMessages: number = 50;
	/** Recent conversations shown to the agent, with summaries and lookup tools; 0 is off. */
	protected readonly pastConversations: number = 0;
	/** Most rows `read_attached_rows` returns per call when a spreadsheet is attached. */
	protected readonly attachedRowsPerRead: number = 200;
	/** Returns a documented context capacity for a concrete provider model, or null when unknown. */
	protected contextWindowTokens(_model: string): number | null { return null; }
	/** Provider reasoning effort used for every run of this agent. */
	protected readonly reasoningEffort: agent.AgentReasoningEffort | null = null;
	protected readonly agentName: string = this.constructor.name;
	protected readonly sdkAgentName: string = this.constructor.name;
	protected readonly workflowName: string = this.constructor.name;
	/** Optional agent-specific model. Omit to use the global `app().ai.model`. */
	protected readonly model?: string;
	/** OpenAI processing tier for this agent. Override to opt into local Flex experiments. */
	protected readonly serviceTier: AIServiceTier = 'default';
	private currentInput: AgentRunInputPayload | null = null;
	#recorder: AgentStreamRecorder | undefined;
	/** Text of the response the stream consumer is reading now. */
	#updateText = '';
	/** Each read response's text by model call number, until a tool start of that response saves it as an update. */
	#responseTexts = new Map<number, string>();
	/** When the person last heard from the running turn, for `progressUpdateSeconds`. */
	#spokeAt = 0;
	/** Model calls this attempt has started, and how many of their responses the stream consumer has finished reading. */
	#modelCalls = 0;
	#readResponses = 0;
	/** Tool starts waiting for the consumer to read their response; released on each response and when the attempt ends. */
	#readWaiters: Array<() => void> = [];
	/** Files attached in the conversation, which `read_attached_rows` may read; null when the run started without any, so it has no such tool. */
	#attachedFiles: Set<string> | null = null;

	/**
	 * Creates a persisted agent runtime for the supplied app context.
	 *
	 * @param context - Trusted user, application scope, and optional conversation context.
	 */
	constructor(protected readonly context: TContext) {}

	/** Aborts when the run stops or loses its worker; pass it to long tools. */
	protected get runSignal(): AbortSignal | undefined { return this.#recorder?.signal; }

	/**
	 * Returns the complete constructor context for durable agent reconstruction.
	 *
	 * ActiveRecord values are reduced to registered model references by the
	 * framework serializer. Mutable fluent input remains explicit run payload
	 * data and is intentionally not part of constructor state.
	 *
	 * @returns Complete context accepted by this agent's constructor.
	 */
	toJSON(): TContext {
		return this.context;
	}

	/**
	 * Sets the user or task input for the next stream or queued run.
	 *
	 * @param message - User or system task input for the agent.
	 * @param files - Media file ids to show the model: images, documents or spreadsheets.
	 * @returns This agent instance for fluent calls.
	 */
	input(message: string, files?: string[]): this {
		this.currentInput = { message, files: agentFileIds(files) };

		return this;
	}

	/**
	 * Runs this agent through a live stream and emits normalized frontend events.
	 *
	 * @param message - Optional user or task input shortcut for this run.
	 * @param emit - Stream event sink used by the HTTP endpoint.
	 * @returns Completed run metadata and final output.
	 */
	async stream(message: string, emit?: agent.AgentEventSink): Promise<agent.AgentRunResult | null>;
	async stream(emit?: agent.AgentEventSink): Promise<agent.AgentRunResult | null>;
	async stream(messageOrEmit?: string | agent.AgentEventSink, emit?: agent.AgentEventSink): Promise<agent.AgentRunResult | null> {
		const streamInput = this.resolveStreamInput(messageOrEmit, emit);
		let state: agent.AgentPersistenceState | null = null;
		const traceId = generateTraceId();
		// Thrown, not streamed: a route answers it (402) before any conversation or stream exists.
		await this.#assertCredits();
		/** Persists progress independently of an optional directly attached transport. */
		const emitEvent: agent.AgentEventSink = async event => {
			await this.#recorder?.emit(event);
			await streamInput.emit(event);
		};

		try {
			await assertAgentFiles(this.currentInput?.files ?? []);
			const prepared = await this.prepareRun(streamInput.message, 'ndjson', traceId, this.currentInput?.files ?? []);

			state = prepared.state;

			await emitEvent({
				type: 'conversation.created',
				conversationId: String(state.conversation.id),
				aiRequestId: state.aiRequest.id ? String(state.aiRequest.id) : null,
				traceId,
				toolDefinitions: state.toolDefinitions,
			});

			await emitEvent({
				type: 'message.created',
				id: String(state.metadata.userMessageId),
				role: 'user',
				content: streamInput.message,
				...prepared.files.length ? { files: prepared.files } : {},
				createdAt: state.metadata.userMessageCreatedAt,
			});

			const result = await this.executePreparedRun(prepared, emitEvent);

			await emitEvent({
				type: 'run.completed',
				conversationId: result.conversationId,
				aiRequestId: result.aiRequestId,
				traceId,
				usage: result.usage,
				creditCost: result.creditCost,
				...(this.exposeProviderCosts() ? { costUSD: result.costUSD } : {}),
				finalOutput: result.finalOutput,
			});
			await this.#summarizeAfterTurn(result.conversationId);

			return result;
		} catch (error) {
			const stopped = this.#recorder?.signal.reason;
			if (error instanceof JobRunStoppedError || stopped instanceof JobRunStoppedError) {
				const stop = stopped instanceof AgentInterruptedError ? stopped : error instanceof JobRunStoppedError ? error : stopped as JobRunStoppedError;
				// Read while this turn still owns the conversation: once settled, a pending turn may start and replace them.
				const unread = stop instanceof AgentInterruptedError ? await this.#unreadSteering() : [];
				if (state) await app().ai.conversations.settleQueuedStop(String(state.rootAiRequest.id), stop.message, stop.status);
				if (state) await this.#settleCredits(String(state.rootAiRequest.id));
				if (unread.length) await this.queueSteeringFollowups(unread, false);
				await streamInput.emit({ type: 'run.error', conversationId: state?.conversation.id ? String(state.conversation.id) : null, aiRequestId: state?.rootAiRequest.id ? String(state.rootAiRequest.id) : null, traceId, error: { code: stop instanceof AgentInterruptedError ? 'agent_interrupted' : 'agent_cancelled', message: stop.message } });
				return null;
			}
			const payload = agentErrorPayload(error, `Unable to run ${this.agentName}.`);

			if (state) {
				const code = error instanceof AIAllowanceExceededError || error instanceof BillingCreditsExhaustedError
					|| payload.code === AI_CONTEXT_LIMIT_EXCEEDED ? payload.code : inactivityFailureCode(error) ?? openAIProviderError(error).code;
				await this.recordRunStatus('failed', () => this.failTrackedRun(state!, payload.message, code), payload.message);
				// After the status transaction commits: settling may charge a card (auto top-up).
				await this.#settleCredits(String(state.rootAiRequest.id));
			}

			await emitEvent({
				type: 'run.error',
				conversationId: state?.conversation.id ? String(state.conversation.id) : null,
				aiRequestId: state?.aiRequest.id ? String(state.aiRequest.id) : null,
				traceId,
				error: payload,
			});

			return null;
		} finally {
			await this.#recorder?.close();
			this.#recorder = undefined;
		}
	}

	/** Runs this agent to completion, preserving the same history and tool lifecycle as stream(). */
	async run(message: string): Promise<agent.AgentRunResult> {
		let failure: string | null = null;
		const result = await this.stream(message, event => { if (event.type === 'run.error') failure = event.error.message; });
		if (!result) throw new Error(failure ?? 'Agent run failed.');
		return result;
	}

	/** Generates and optionally stores an image under the active agent attempt. */
	generateImage<TStored = unknown>(input: import('./contracts/AI').GenerateImageInput, options: import('./contracts/AI').GenerateImageOptions<TStored> = {}) {
		return app().ai.generateImage(input, { user: this.userId(), [app().ai.scopeField]: this.scopeId(), ...options });
	}

	/** Generates an embedding under the active agent attempt. */
	generateEmbedding(input: string, model?: string, options: import('./contracts/AI').RequestLogOptions = {}) {
		return app().ai.generateEmbedding(input, model, { user: this.userId(), [app().ai.scopeField]: this.scopeId(), ...options });
	}

	/** Generates schema-validated output under the active agent attempt. */
	generateStructured<TValue>(input: import('./contracts/AI').GenerateStructuredInput<TValue>, options: import('./contracts/AI').AIResponseLogOptions = {}) {
		return app().ai.generateStructured(input, { user: this.userId(), [app().ai.scopeField]: this.scopeId(), ...options });
	}

	/**
	 * Prepares and dispatches this agent to the queue for background execution.
	 *
	 * @param message - Optional user or task input shortcut for this run.
	 * @param options - Per-dispatch queue options. `options.queue` is the named queue/channel workers listen on, not the payload data.
	 * @returns Committed identifiers for saved-state reads and live attachment. Repeated submission keys return the same run.
	 */
	async queue(message: string, options?: AgentQueueOptions): Promise<agent.QueuedAgentRunResponse>;
	async queue(options?: AgentQueueOptions): Promise<agent.QueuedAgentRunResponse>;
	async queue(messageOrOptions: string | AgentQueueOptions = {}, options: AgentQueueOptions = {}): Promise<agent.QueuedAgentRunResponse> {
		const queueInput = this.resolveQueueInput(messageOrOptions, options);
		const serializedAgent = await this.serializeForQueue();
		await assertAgentFiles(this.currentInput?.files ?? []);
		try {
			return await agentAdmission({ key: queueInput.options.idempotencyKey, actor: this.userId(), scope: this.scopeId(), agent: this.agentName, payload: { agent: serializedAgent, message: queueInput.message, ...this.currentInput?.files.length ? { files: this.currentInput.files } : {} } }, async binding => {
				// Only a new submission is checked: a repeated key returns its accepted run before this.
				await this.#assertCredits();
				const traceId = generateTraceId();
				const prepared = await this.prepareRun(queueInput.message, 'queue', traceId, this.currentInput?.files ?? []);
				if (binding) await prepared.state.rootAiRequest.assign(binding).setDb(app().ai.models.request.getDb()).save();
				return prepared;
			}, async prepared => {
				let jobId: queue.QueueJobId;
				try {
					jobId = await app().queue.dispatch(new AgentRunJob(this.queuedRunPayload(prepared, serializedAgent)), queueInput.options);
				} catch (error) {
					const current = await app().ai.models.request.findOrFail(prepared.state.rootAiRequest.id);
					// A fast worker may already have recorded acceptance before the producer lost its reply.
					if (current.status === AI_REQUEST_STATUS.pending && recordValue(current.request)?.queueJobId === undefined) {
						const message = error instanceof Error ? error.message : 'Queue dispatch failed.';
						await this.failTrackedRun(prepared.state, message, 'queue_dispatch_failed');
						await this.#recorder?.fail(message);
					}
					throw error;
				}
				await this.markQueued(prepared.state, jobId);
				return { jobId, conversationId: String(prepared.state.conversation.id), aiRequestId: String(prepared.state.rootAiRequest.id), traceId: prepared.traceId };
			});
		} finally {
			await this.#recorder?.close();
			this.#recorder = undefined;
		}
	}

	/** Serializes a registered agent before queue preparation creates audit records. */
	protected async serializeForQueue(): Promise<SerializedValueEnvelope> {
		return serializeQueuedAgent(this.agentName, this);
	}

	/**
	 * Resolves the current stream input from the fluent input state or shortcut argument.
	 *
	 * @param messageOrEmit - Optional message shortcut or stream event sink.
	 * @param emit - Optional stream event sink when a message shortcut is supplied.
	 * @returns Resolved message and event sink for this stream run.
	 */
	private resolveStreamInput(messageOrEmit?: string | agent.AgentEventSink, emit?: agent.AgentEventSink): ResolvedStreamInput {
		if (typeof messageOrEmit === 'string') {
			this.input(messageOrEmit);

			return {
				message: this.resolvedInputMessage(),
				emit: emit ?? noopAgentEventSink,
			};
		}

		return {
			message: this.resolvedInputMessage(),
			emit: messageOrEmit ?? noopAgentEventSink,
		};
	}

	/**
	 * Resolves the current queue input from the fluent input state or shortcut argument.
	 *
	 * @param messageOrOptions - Optional message shortcut or dispatch options.
	 * @param options - Optional dispatch options when a message shortcut is supplied.
	 * @returns Resolved message and dispatch options for this queued run.
	 */
	private resolveQueueInput(messageOrOptions: string | AgentQueueOptions, options: AgentQueueOptions): ResolvedQueueInput {
		if (typeof messageOrOptions === 'string') {
			this.input(messageOrOptions);

			return {
				message: this.resolvedInputMessage(),
				options,
			};
		}

		return {
			message: this.resolvedInputMessage(),
			options: messageOrOptions,
		};
	}

	/**
	 * Returns the currently configured input message or throws before work starts.
	 *
	 * @returns Current run input message.
	 */
	private resolvedInputMessage(): string {
		if (this.currentInput === null) {
			throw new Error(`${this.agentName} requires input before it can run.`);
		}

		return this.currentInput.message;
	}

	/**
	 * Resumes a prepared queued run from a worker process.
	 *
	 * @param payload - Queued agent run payload.
	 * @returns Completed run metadata and final output.
	 */
	async runQueued(payload: agent.QueuedAgentRunPayload, context?: queue.QueueableJobContext): Promise<agent.AgentRunResult> {
		if (payload.agentName !== this.agentName) {
			throw new Error(`Queued payload for "${payload.agentName}" cannot run on "${this.agentName}".`);
		}

		let state: agent.AgentPersistenceState | null = null;
		try {
			const prepared = await this.preparedRunFromQueuedPayload(payload, async restored => {
				state = restored;
				if (app().ai.conversations.enabled) {
					this.#recorder = new AgentStreamRecorder(restored, context);
					await this.#recorder.begin('running');
				}
				restored.conversation = await app().ai.models.conversation.findOrFail(restored.conversation.id);
				restored.rootAiRequest = await app().ai.models.request.findOrFail(restored.rootAiRequest.id);
				restored.aiRequest = restored.rootAiRequest;
				// The delivery itself also proves acceptance if execution beats the producer acknowledgement.
				if (context) await this.markQueued(restored, context.job.id);
				await this.beforeQueuedRun(restored.rootAiRequest, restored.conversation);
			});
			const finalized = recordValue(prepared.state.rootAiRequest.response)?.providerFinalized === true;
			if (!finalized) prepared.invocation.input.push(...await this.queuedRunContinuation(prepared.state));
			const result = finalized ? await this.resumeFinalizedTrackedRun(prepared) : await this.executePreparedRun(prepared, async event => { await this.#recorder?.emit(event); await this.onQueuedEvent(event); });
			await this.onQueuedEvent({ type: 'run.completed', conversationId: result.conversationId, aiRequestId: result.aiRequestId, traceId: prepared.state.traceId, usage: result.usage, creditCost: result.creditCost, costUSD: result.costUSD, finalOutput: result.finalOutput });
			await this.#summarizeAfterTurn(result.conversationId);
			return result;
		} catch (error) {
			const stopped = this.#recorder?.signal.reason;
			/** Tells the application how the queued turn ended without replacing the original failure. */
			const ended = async (code: string, message: string) => {
				try { await this.onQueuedEvent({ type: 'run.error', conversationId: state ? String((state as agent.AgentPersistenceState).conversation.id) : null, aiRequestId: payload.aiRequestId ?? null, traceId: state ? (state as agent.AgentPersistenceState).traceId : '', error: { code, message } }); }
				catch { /* the run's own failure is the one to report */ }
			};
			if (error instanceof JobRunStoppedError || stopped instanceof JobRunStoppedError) {
				const stop = stopped instanceof AgentInterruptedError ? stopped : error instanceof JobRunStoppedError ? error : stopped as JobRunStoppedError;
				// Read while this turn still owns the conversation: once settled, a pending turn may start and replace them.
				const unread = stop instanceof AgentInterruptedError ? await this.#unreadSteering() : [];
				if (payload.aiRequestId) await app().ai.conversations.settleQueuedStop(payload.aiRequestId, stop.message, stop.status);
				if (payload.aiRequestId) await this.#settleCredits(payload.aiRequestId);
				if (unread.length) await this.queueSteeringFollowups(unread, false);
				await ended(stop instanceof AgentInterruptedError ? 'agent_interrupted' : 'agent_cancelled', stop.message);
				throw stop;
			}
			if (isQueueRetryLaterError(error)) { if (this.#recorder?.claimed) await this.recordRunStatus('waiting'); throw error; }
			const providerError = openAIProviderError(error);
			const contextLimit = isOpenAIContextLimitError(error) ? new AIContextLimitError() : null;
			const creditCode = error instanceof BillingCreditsExhaustedError ? 'credits_exhausted'
				: error instanceof AIAllowanceExceededError ? error.publicCode : null;
			const code = contextLimit?.code ?? creditCode ?? inactivityFailureCode(error) ?? providerError.code;
			const message = contextLimit?.message ?? (error instanceof Error ? error.message : `Unable to run ${this.agentName}.`);
			const queueFailure = contextLimit || creditCode ? new QueueTerminalError(message) : error;
			if (state && (!this.#recorder || this.#recorder.claimed)) {
				if (!contextLimit && context && context.willRetry?.(queueFailure) !== false && this.#recorder) {
					await context.assertOwnership?.();
					await app().ai.conversations.settleQueuedRetry(payload.aiRequestId!, context.job.attempts);
				} else {
					await this.recordRunStatus('failed', () => this.failTrackedRun(state!, message, code), message);
					// Provider work done before the failure still cost money; settled after the status
					// transaction commits, because settling may charge a card (auto top-up).
					await this.#settleCredits(String((state as agent.AgentPersistenceState).rootAiRequest.id));
					await ended(code ?? 'agent_failed', message);
				}
			}
			throw queueFailure;
		} finally {
			await this.#recorder?.close();
			this.#recorder = undefined;
		}
	}

	/** Sees a queued turn's events, then `run.completed` or `run.error`. */
	protected async onQueuedEvent(_event: agent.AgentStreamEvent): Promise<void> {}

	/**
	 * Sees steering the running turn has read (`read`), or that became the
	 * conversation's next turn because it arrived too late or the turn was
	 * interrupted for it (`followup`).
	 */
	protected async onSteered(_messages: AgentSteeringMessage[], _how: 'read' | 'followup' = 'read'): Promise<void> {}

	/**
	 * Refreshes app context once the turn owns its conversation, before instructions
	 * and credit allowance. Retries must recognize the same root request. Skip domain
	 * work when root.response.providerFinalized is true (a settlement-only retry).
	 */
	protected async beforeQueuedRun(_root: AiRequest, _conversation: AiConversation): Promise<void> {}

	/**
	 * Checks saved provider output before the queue publishes completion.
	 * A retry reuses the checkpoint and may call this hook again for the same root.
	 */
	protected async beforeQueuedCompletion(_root: AiRequest, _conversation: AiConversation): Promise<void> {}

	/**
	 * Resumes only settlement for a queued run whose provider output is durable.
	 *
	 * This closes the credit-settlement/root-save retry window without replaying
	 * model turns, hosted tools, images, or embeddings that already completed.
	 *
	 * @param prepared - Restored queued root with a provider-finalized response.
	 * @returns Completed run result rebuilt from the persisted root response.
	 */
	private async resumeFinalizedTrackedRun(prepared: PreparedAgentRun): Promise<agent.AgentRunResult> {
		const billing = await this.settleFinalizedTrackedRun(prepared.state);
		const response = recordValue(prepared.state.rootAiRequest.response);

		return {
			conversationId: String(prepared.state.conversation.id),
			aiRequestId: prepared.state.rootAiRequest.id ? String(prepared.state.rootAiRequest.id) : null,
			traceId: prepared.traceId,
			usage: billing.usage,
			creditCost: billing.creditCost,
			costUSD: billing.costUSD,
			finalOutput: stringValue(response?.finalOutput) ?? '',
		};
	}

	/**
	 * Returns the SDK tools that should be available for this agent run.
	 *
	 * @returns Agents SDK tools for this agent.
	 */
	protected abstract tools(): agent.AgentTool[];

	/**
	 * Returns the system instructions for this agent.
	 *
	 * @returns Promise resolving to the system instructions sent to the model and persisted for debugging.
	 */
	abstract instructions(): Promise<string>;

	/**
	 * Returns the reasoning summary mode for this agent, or null to keep it off.
	 *
	 * @returns Reasoning summary mode requested from the provider.
	 */
	protected reasoningSummaryMode(): agent.AgentReasoningSummaryMode | null {
		return null;
	}

	/**
	 * Returns a structured output schema for the SDK agent, or null for text output.
	 *
	 * @returns Agent output type used to parse final model output.
	 */
	protected outputType(): AgentOutputType | null {
		return null;
	}

	/**
	 * Converts the SDK final output into the assistant message text stored by application.
	 *
	 * @param finalOutput - Final output returned by the Agents SDK.
	 * @param streamedText - Text accumulated from output deltas while streaming.
	 * @returns Assistant message content to persist and emit.
	 */
	protected finalOutputText(finalOutput: unknown, streamedText: string): string {
		return defaultAgentFinalOutputText(finalOutput, streamedText);
	}

	/**
	 * Performs app-owned side effects after the model has produced a final output.
	 *
	 * @param _state - Active persistence state for the completed run.
	 * @param _finalOutput - Final output returned by the Agents SDK.
	 * @returns Optional metadata to store on the tracked AI response.
	 */
	protected async afterFinalOutput(
		_state: agent.AgentPersistenceState,
		_finalOutput: unknown,
	): Promise<Record<string, unknown> | null> {
		return null;
	}

	/**
	 * Returns structured final output to store on the tracked AI response.
	 *
	 * @param finalOutput - Final output returned by the Agents SDK.
	 * @returns Structured output for audit storage, or undefined for plain text.
	 */
	protected structuredFinalOutput(finalOutput: unknown): unknown | undefined {
		return typeof finalOutput === 'object' && finalOutput !== null ? finalOutput : undefined;
	}

	/**
	 * Builds the complete provider input for a run.
	 *
	 * @param context - Current message and previous provider-shaped input items.
	 * @returns Provider-compatible input items for this run.
	 */
	protected async buildInput(context: AgentInputContext): Promise<agent.AgentModelInput> {
		return [
			...context.previousMessages,
			context.files?.length ? userInputMessage(agentUserContent(context.message, context.files)) : this.userMessage(context.message),
		];
	}

	/**
	 * Builds a provider-compatible user message.
	 *
	 * @param content - Message text to send as user input.
	 * @returns Agents SDK user message item.
	 */
	protected userMessage(content: string): Extract<agent.AgentModelInputMessage, { role: 'user' }> {
		return userInputMessage(content);
	}

	/**
	 * Builds a provider-compatible system message.
	 *
	 * @param content - System context or instruction text.
	 * @returns Agents SDK system message item.
	 */
	protected systemMessage(content: string): Extract<agent.AgentModelInputMessage, { role: 'system' }> {
		return systemInputMessage(content);
	}

	/**
	 * Builds a provider-compatible assistant message.
	 *
	 * @param content - Assistant text from an earlier turn.
	 * @returns Agents SDK assistant message item.
	 */
	protected assistantMessage(content: string): Extract<agent.AgentModelInputMessage, { role: 'assistant' }> {
		return assistantInputMessage(content);
	}

	/**
	 * Returns lightweight queue metadata used without reconstructing the agent.
	 *
	 * Subclasses should expose only identifiers needed by lifecycle projections.
	 * Constructor state belongs in `toJSON()` and is not duplicated here.
	 *
	 * @returns Application-owned queue lifecycle metadata.
	 */
	protected queueMetadata(): Record<string, string> {
		return {};
	}

	/**
	 * Builds the trace metadata for an SDK runner invocation.
	 *
	 * @param conversation - Conversation attached to the run.
	 * @returns Trace metadata sent to the Agents SDK.
	 */
	protected traceMetadata(conversation: AiConversation): Record<string, string> {
		return {
			app: 'db3',
			agent: this.agentName,
			scopeId: this.scopeId(),
			[`${app().ai.scopeField}Id`]: this.scopeId(),
			conversationId: String(conversation.id),
		};
	}

	/**
	 * Returns additional server-owned values to expose to local tools.
	 *
	 * Subclasses can add task identifiers here when a queued run needs to keep
	 * model-visible tool arguments separate from application-owned boundaries.
	 *
	 * @param _state - Active persistence state, or undefined for a no-run preview.
	 * @returns Additional tool context values.
	 */
	protected toolRunContext(_state?: agent.AgentPersistenceState): Partial<agent.AgentRunContext> {
		return {};
	}

	/**
	 * Returns application-owned metadata that scopes a conversation.
	 *
	 * Values are persisted when a conversation is created and compared again
	 * before later turns are appended, preventing one workflow context from
	 * accidentally continuing inside another.
	 *
	 * @returns Stable conversation-scope metadata for this agent instance.
	 */
	protected conversationMetadata(): Record<string, string | null> {
		return {};
	}

	/**
	 * Returns persisted agent identities permitted to continue this conversation.
	 *
	 * Concrete agents normally accept only their own stable identity. A narrowly
	 * scoped replacement agent may override this hook to continue conversations
	 * created by the exact predecessor it supersedes.
	 *
	 * @returns Persisted agent names accepted by conversation authorization.
	 */
	protected conversationAgentNames(): string[] {
		return [this.agentName];
	}

	/** This agent's conversations: same scope, owner, agent names and metadata. */
	protected conversationFamily(): ConversationFamily {
		return { scope: this.scopeId(), user: this.userId() || null, agents: this.conversationAgentNames(), metadata: this.conversationMetadata() };
	}

	/**
	 * Kinds of things this agent can show people by linking them in its reply, such as
	 * {@link fileViewKind}. Each adds its tools and a section of the instructions.
	 */
	protected views(): AgentViewKind[] { return []; }

	/**
	 * Who asked for this turn. They are told when it ends (see `ai.streaming.attention`).
	 * Defaults to the conversation's user; shared conversations override it with the
	 * person acting, for example from their own context field.
	 */
	protected requesterId(): string { return this.userId(); }

	/** The running turn's conversation and root request, while a recorder owns it. */
	#runIdentity(): { conversationId: string; aiRequestId: string } | null {
		const state = this.#recorder?.state;
		return state?.conversation.id && state.rootAiRequest.id ? { conversationId: String(state.conversation.id), aiRequestId: String(state.rootAiRequest.id) } : null;
	}

	/** Scope of the notes this agent saves and reads with memory tools, such as `project:<id>`; null is off. */
	protected memoryScope(): string | null { return null; }

	/**
	 * Skills this agent may use, listed in its instructions by description. Skills with a
	 * `path` are read with the agent's shell; the others through `skill_open`. Return
	 * `builtInSkills()` to give an agent the framework's own; none by default.
	 */
	protected async skills(): Promise<AgentSkill[]> { return []; }

	/** Sees a memory note saved or deleted. */
	protected async onMemoryChanged(): Promise<void> {}

	/** Sees a conversation after its summary was updated. */
	protected async onConversationSummarized(_conversation: AiConversation): Promise<void> {}

	/** Updates the conversation's summary after a finished turn; a failure never fails the turn. */
	async #summarizeAfterTurn(conversationId: string): Promise<void> {
		if (this.pastConversations <= 0) return;
		try {
			const conversation = await summarizeConversation(conversationId, message => this.conversationTitle(message));
			if (conversation) await this.onConversationSummarized(conversation);
		} catch (error) {
			app().log.warn({ action: 'ai:conversation-summary-failed', agent: this.agentName, conversationId }, error instanceof Error ? error.message : 'Unable to summarize the conversation.');
		}
	}

	/**
	 * Builds the title for a newly created conversation.
	 *
	 * @param message - Initial message for the run.
	 * @returns Compact conversation title.
	 */
	protected conversationTitle(message: string): string {
		const title = message.replace(/\s+/g, ' ').trim();

		if (title.length <= 72) return title || `${this.sdkAgentName} conversation`;

		return `${title.slice(0, 69).trim()}...`;
	}

	/**
	 * Resolves the model used by this agent run.
	 *
	 * @returns Agent-specific model or the global application model.
	 */
	protected resolvedModel(): string {
		return this.model ?? app().ai.model;
	}

	/**
	 * Returns the application credit charge reserved before this agent turn.
	 *
	 * The shared runtime remains unmetered by default because concrete agents
	 * own the product bucket and minimum debit that permits work to begin.
	 * Provider retries reuse the same tracked request id, so allowance adapters
	 * can make repeated checks idempotent.
	 *
	 * @returns Concrete agent charge, or null when funded by another workflow.
	 */
	protected usageCharge(): AIUsageCharge | null {
		return null;
	}

	/**
	 * Returns the billable charge for this invocation.
	 *
	 * Nested agents belong to the outer request tree and therefore cannot
	 * reserve or settle credits independently.
	 *
	 * @returns Top-level product charge, or null for nested and unmetered runs.
	 */
	private billableUsageCharge(): AIUsageCharge | null {
		return this.context.parentAiRequestId ? null : this.usageCharge();
	}

	/**
	 * What this agent's credit spends are recorded as (such as an app id) when the app charges
	 * runs to credits (`AIOptions.credits`); Usage pages group spends by it. Defaults to the agent
	 * name before its first dot. Return null for an agent that charges its own work.
	 */
	protected creditSource(): string | null {
		return this.agentName.split('.')[0] || this.agentName;
	}

	/**
	 * Whether this run may start after its owner ran out of credits, because it finishes work
	 * already started, such as cleaning up what an earlier run created. It is still charged.
	 */
	protected startsWithoutCredits(): boolean {
		return false;
	}

	/** The wallet a top-level run spends, or null when this run spends no credits. */
	async #creditWallet(): Promise<{ ownerId: string; wallet?: string; bucket: string; source: string } | null> {
		const options = app().ai.credits;
		const source = this.creditSource();
		const scope = this.scopeId();
		if (!options || source === null || !scope || this.context.parentAiRequestId) return null;
		const payer = options.wallet ? await options.wallet(scope) : { ownerId: scope };
		if (!payer) return null;
		return { ownerId: payer.ownerId, ...(payer.wallet ? { wallet: payer.wallet } : {}), bucket: options.bucket, source };
	}

	/** Refuses to start a top-level run while its wallet has no credits left. */
	async #assertCredits(): Promise<void> {
		const wallet = await this.#creditWallet();
		if (!wallet || this.startsWithoutCredits() || await app().billing.credits.canStart(wallet)) return;
		throw new BillingCreditsExhaustedError(wallet.ownerId, wallet.bucket, (await app().billing.credits.balance(wallet)).available, false, wallet.wallet ?? null);
	}

	/**
	 * Settles a top-level run's provider cost so far as credits, however the run ended. Settling
	 * again later (a continued or retried run) spends only the difference. A billing failure is
	 * logged and never changes how the run itself ends.
	 * @returns Credits the run has cost in all, or null when it spends no credits.
	 */
	async #settleCredits(rootAiRequestId: string, costUSD?: number): Promise<number | null> {
		try {
			const wallet = await this.#creditWallet();
			if (!wallet) return null;
			const cost = costUSD ?? (await app().ai.models.request.runCostSummary(rootAiRequestId))?.totalCostUSD ?? 0;
			const total = app().billing.credits.forCost(wallet.bucket, cost * 100);
			await app().billing.credits.settle({ ...wallet, key: `ai-run:${rootAiRequestId}`, total });
			return total;
		} catch (error) {
			app().log.error({ err: error, action: 'ai:credits-settle-failed', agent: this.agentName, aiRequestId: rootAiRequestId }, 'AI credits for this run could not be recorded.');
			return null;
		}
	}

	/**
	 * Returns the model settings shared by live execution and dry-run previews.
	 *
	 * @returns Agents SDK model settings for this agent.
	 */
	protected modelSettings(): ModelSettings {
		const reasoningSummaryMode = this.reasoningSummaryMode();

		return {
			parallelToolCalls: false,
			toolChoice: 'auto',
			...(this.reasoningEffort || reasoningSummaryMode ? {
				reasoning: {
					...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
					...(reasoningSummaryMode ? { summary: reasoningSummaryMode } : {}),
				},
			} : {}),
		};
	}

	/**
	 * Returns the exact first-turn OpenAI Responses request body without calling
	 * OpenAI or creating persistence state.
	 *
	 * The preview enters the same Agents SDK request-preparation path used by a
	 * live run. A request-capturing model stops execution at the provider boundary
	 * before any network transport or tool callback can run.
	 *
	 * @returns JSON request body that would be sent to `responses.create`.
	 *
	 * @example
	 * const request = await agent
	 * 	.input('Complete this task.')
	 * 	.previewRequest();
	 */
	async previewRequest(): Promise<Record<string, unknown>> {
		const model = this.resolvedModel();
		const invocation = await this.prepareAgentInvocation(
			this.resolvedInputMessage(),
			[],
		);

		return openAIResponseRequestBody({
			agent: this.sdkAgent(invocation, model),
			context: this.requestPreviewContext(),
			input: invocation.input,
			maxTurns: this.maxTurns,
			model,
			modelSettings: modelSettingsForProvider(invocation.modelSettings, AI_PROVIDER.openai, this.serviceTier),
		});
	}

	/**
	 * Builds the application-owned values used for one SDK model invocation.
	 *
	 * @param message - Current user or task message.
	 * @param previousMessages - Prior provider-compatible conversation input.
	 * @returns Prepared values shared by live execution and request previews.
	 */
	private async prepareAgentInvocation(
		message: string,
		previousMessages: agent.AgentModelInput,
		files: string[] = [],
		conversationId: string | null = null,
	): Promise<PreparedAgentInvocation> {
		const family = this.pastConversations > 0 ? this.conversationFamily() : null;
		const memory = this.memoryScope();
		const attached = attachedFileIds(previousMessages, files);
		this.#attachedFiles = attached.size ? attached : null;
		const views = this.views();
		const skills = await this.skills();
		const notifies = Boolean(app().ai.conversations.options?.attention);
		const tools = [...this.tools(), ...views.flatMap(view => view.tools?.() ?? []), ...family ? pastConversationTools(family, () => conversationId) : [], ...memory ? memoryTools(memory, () => conversationId, () => this.onMemoryChanged()) : [], ...attached.size ? [attachedRowsTool(() => attached, this.attachedRowsPerRead)] : [], ...notifies ? [notifyUserTool(() => this.#runIdentity())] : [], ...skillTools(skills)];
		const sections = [await this.instructions()];
		if (skills.length) sections.push(skillInstructions(skills));
		if (notifies) sections.push(NOTIFY_USER_INSTRUCTIONS);
		if (views.length) sections.push(await viewInstructions(views));
		if (memory) sections.push(memoryInstructions(await listMemories(memory)));
		if (family) sections.push(pastConversationsInstructions(await listConversations(family, { exclude: conversationId, limit: this.pastConversations })));

		return {
			instructions: sections.join('\n\n'),
			input: [...await this.buildInput({
				message,
				files,
				previousMessages,
			})],
			modelSettings: this.modelSettings(),
			outputType: this.outputType(),
			tools,
			toolDefinitions: agentToolDefinitions(tools),
		};
	}

	/**
	 * Creates the SDK Agent from one shared prepared invocation.
	 *
	 * @param invocation - Application-owned request values.
	 * @param model - Provider model selected for this attempt.
	 * @returns Configured Agents SDK Agent.
	 */
	private sdkAgent(
		invocation: PreparedAgentInvocation,
		model: string,
		admitComputer?: (name: string, callId: string) => Promise<void>,
	): SdkAgent<agent.AgentRunContext, AgentOutputType<unknown>> {
		const tools = admitComputer ? invocation.tools.map(tool => {
			if (tool.type !== 'computer') return tool;
			return { ...tool,
				/** Persists this browser call before the SDK can send any input. */
				async needsApproval(context, action, callId) {
					if (!callId) throw new QueueTerminalError('The computer call lacks its provider identity.');
					await admitComputer(tool.name, callId);
					return tool.needsApproval(context, action, callId);
				},
			} satisfies typeof tool;
		}) : invocation.tools;
		return new SdkAgent<agent.AgentRunContext, AgentOutputType<unknown>>({
			name: this.sdkAgentName,
			instructions: invocation.instructions,
			model,
			tools,
			...(invocation.outputType ? { outputType: invocation.outputType } : {}),
		});
	}

	/**
	 * Builds non-persisted SDK context for first-request preparation.
	 *
	 * These runtime-only values are not included in the OpenAI request. They let
	 * the Runner evaluate the same configured tools and dynamic SDK capabilities
	 * without creating a conversation or AI request.
	 *
	 * @returns Tool context used only while the SDK prepares the preview request.
	 */
	private requestPreviewContext(): agent.AgentRunContext {
		return {
			...this.toolRunContext(),
			userId: this.userId(),
			scopeId: this.scopeId(),
			[`${app().ai.scopeField}Id`]: this.scopeId(),
			conversationId: this.context.conversationId || 'request-preview',
			aiRequestId: null,
			rootAiRequestId: null,
			traceId: 'request-preview',
			emitToolProgress: noopAgentEventSink,
		};
	}

	/**
	 * Returns the provider failover selection for this agent's runs.
	 *
	 * Return an ordered provider list to fail over using each provider's default
	 * model, or an ordered provider-to-model record to pin a comparable model per
	 * provider. The agent's reasoning settings apply to every attempt. Null uses
	 * the app default chain, which is OpenAI-only unless configured otherwise.
	 *
	 * @example
	 * protected override provider(): AIProviderSelection {
	 * 	return {
	 * 		[AI_PROVIDER.openai]: this.resolvedModel(),
	 * 		[AI_PROVIDER.openrouter]: 'comparable-model',
	 * 	};
	 * }
	 *
	 * @returns Provider selection for this agent, or null for the app default.
	 */
	protected provider(): AIProviderSelection | null {
		return null;
	}

	/**
	 * Resolves a new or existing conversation and verifies it belongs to this context.
	 *
	 * @param message - Current run message.
	 * @param traceId - Trace id generated for this run.
	 * @param transport - Transport that started the run.
	 * @returns Conversation for the run.
	 */
	private async resolveConversation(message: string, traceId: string, transport: string): Promise<AiConversation> {
		if (this.context.conversationId) {
			const conversation = await app().ai.models.conversation.findOrFail(this.context.conversationId);

			this.assertConversationAccess(conversation);

			return conversation;
		}

		return await new (app().ai.models.conversation)({
			user: this.userId() || null,
			[app().ai.scopeField]: this.scopeId(),
			agent: this.agentName,
			title: this.conversationTitle(message),
			metadata: {
				traceId,
				transport,
				...this.conversationMetadata(),
			},
		}).save();
	}

	/**
	 * Throws when a requested conversation is not owned by this agent context.
	 *
	 * @param conversation - Existing conversation requested by the caller.
	 */
	private assertConversationAccess(conversation: AiConversation): void {
		const conversationUserId = entityRefId(conversation.user);
		const conversationScopeId = entityRefId((conversation as unknown as Record<string, unknown>)[app().ai.scopeField]);

		if ((conversationUserId ?? '') !== this.userId()) {
			throw new AgentAuthorizationError('Permission denied.');
		}

		if ((conversationScopeId ?? '') !== this.scopeId()) {
			throw new AgentAuthorizationError('Permission denied.');
		}

		if (conversation.agent && !this.conversationAgentNames().includes(conversation.agent)) {
			throw new AgentAuthorizationError('Permission denied.');
		}

		for (const [key, expectedValue] of Object.entries(this.conversationMetadata())) {
			const metadata = conversation.metadata ?? {};

			if (!Object.prototype.hasOwnProperty.call(metadata, key)) continue;

			const actualValue = metadata[key] ?? null;

			if (actualValue !== expectedValue) {
				throw new AgentAuthorizationError('Permission denied.');
			}
		}
	}

	/**
	 * Prepares conversation, request, and input messages before an SDK run starts.
	 *
	 * @param message - Current run message.
	 * @param transport - Transport that started the run.
	 * @param traceId - Trace id for the run.
	 * @returns Prepared run state ready for stream or queue execution.
	 */
	private async prepareRun(message: string, transport: string, traceId: string, files: string[]): Promise<PreparedAgentRun> {
		if (app().ai.conversations.enabled && transport !== 'queue') {
			// Transaction invariant: Avoid a rejected direct/stream turn leaving a pending request, orphan
			// conversation/messages or partial stream ownership before provider execution.
			// TODO(transaction-review): Review invocation preparation inside this boundary and nested recorder
			// savepoints; keep only the writes required by the admission invariant.
			return app().ai.models.request.getDb().transaction(transaction => ActiveRecord.withDb(transaction, () => this.prepareRunRecords(message, transport, traceId, files)));
		}
		return this.prepareRunRecords(message, transport, traceId, files);
	}

	/** Prepares admission under the caller's transaction so rejected turns leave no pending rows. */
	private async prepareRunRecords(message: string, transport: string, traceId: string, files: string[]): Promise<PreparedAgentRun> {
		const model = this.resolvedModel();
		const conversation = await this.resolveConversation(message, traceId, transport);
		if (app().ai.conversations.enabled) await app().ai.models.conversation.where('id', conversation.id).forUpdate().firstOrFail();
		const previousMessages = await this.previousMessages(conversation);
		const invocation = await this.prepareAgentInvocation(message, previousMessages, files, conversation.id ? String(conversation.id) : null);
		const state = await this.startTrackedRun({
			conversation,
			invocation,
			message,
			model,
			traceId,
			transport,
		});
		if (app().ai.conversations.enabled) {
			this.#recorder = new AgentStreamRecorder(state);
			await this.#recorder.begin(transport === 'queue' ? 'queued' : 'running');
		}
		const userMessage = await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.user,
			content: message,
			contentJson: null,
			metadata: {
				eventType: 'user_message',
				traceId,
				...files.length ? { files } : {},
			},
		});

		state.metadata.userMessageId = String(userMessage.id);
		state.metadata.userMessageCreatedAt = dateString(userMessage.createdAt);

		return {
			message,
			files,
			model,
			serviceTier: this.serviceTier,
			traceId,
			previousMessages,
			invocation,
			state,
		};
	}

	/**
	 * Loads a prepared run from a queued payload.
	 *
	 * @param payload - Queued run payload.
	 * @returns Prepared run state for worker execution.
	 */
	private async preparedRunFromQueuedPayload(payload: agent.QueuedAgentRunPayload, activate: (state: agent.AgentPersistenceState) => Promise<void>): Promise<PreparedAgentRun> {
		if (!payload.aiRequestId) {
			throw new Error('Queued agent run is missing an AI request id.');
		}

		const conversation = await app().ai.models.conversation.findOrFail(payload.conversationId);
		const aiRequest = await app().ai.models.request.findOrFail(payload.aiRequestId);

		this.assertConversationAccess(conversation);

		const state: agent.AgentPersistenceState = {
			conversation, rootAiRequest: aiRequest, aiRequest,
			nextSequence: await nextMessageSequence(conversation),
			model: payload.model, traceId: payload.traceId, startTimeMs: Date.now(),
			metadata: {}, toolDefinitions: [], hostedToolUsage: {}, hostedToolCallIds: new Set(), citations: [], toolArgumentsByCallId: {},
		};
		await activate(state);
		const previousMessages = await this.previousMessages(conversation, String(aiRequest.id));
		const files = agentFileIds(payload.files);
		const invocation = await this.prepareAgentInvocation(payload.message, previousMessages, files, payload.conversationId);
		state.toolDefinitions = invocation.toolDefinitions;
		return { message: payload.message, files, model: payload.model, serviceTier: payload.serviceTier ?? 'default', traceId: payload.traceId, previousMessages, invocation, state };
	}

	/**
	 * Reconciles an interrupted tool against application-owned durable work.
	 * Return its final tool result only when the operation is safe to recover;
	 * undefined retains the normal interrupted-call result. Never blindly rerun side effects.
	 * Recovery happens before provider admission, so waiting consumes no model capacity.
	 */
	protected async recoverQueuedToolCall(_message: AiMessage, _root: AiRequest): Promise<unknown | undefined> {
		return undefined;
	}

	/**
	 * Restores the current queued run after its original task input, without truncating
	 * completed research or replaying tools. Historical conversation limits apply only
	 * to earlier runs. Known durable tools may repair missing results after a crash.
	 */
	private async queuedRunContinuation(state: agent.AgentPersistenceState): Promise<agent.AgentModelInput> {
		const messages = await app().ai.models.message.where('conversation', state.conversation.id)
			.where('aiRequest', state.rootAiRequest.id).orderBy('sequence', 'asc').all();
		if (messages.some(message => recordValue(message.metadata)?.nativeComputer === true)) {
			throw new QueueTerminalError('Computer use requires a new authorized browser run.');
		}
		const receipts: Array<{ message: AiMessage; receipt: NonNullable<ReturnType<typeof savedHostedReceipt>> }> = [];
		for (const message of messages) {
			const receipt = savedHostedReceipt(message);
			if (!receipt) continue;
			if (state.recoveredHostedToolAccount && state.recoveredHostedToolAccount !== receipt.account) {
				throw new QueueTerminalError('AI hosted tool continuation has conflicting provider accounts.');
			}
			state.recoveredHostedToolAccount = receipt.account;
			receipts.push({ message, receipt });
		}
		if (state.recoveredHostedToolAccount && !app().ai.resolveProviders(this.provider(), state.model)
			.some(attempt => hostedToolAccount(attempt) === state.recoveredHostedToolAccount)) {
			throw new QueueTerminalError('AI hosted tool continuation requires its original provider account and model.');
		}
		const hosted = new Map<string, { messageId: string; item: AgentInputItem }>();
		let remainingImageBytes = maximumHostedImageReplayBytes;
		for (const { message, receipt } of receipts) {
			let item = receipt.item;
			if (item.type === 'hosted_tool_call' && item.name === 'image_generation_call' && item.status === 'completed') {
				const image = readHostedImageReceipt(receipt.id, recordValue(message.contentJson)?.result);
				if (!image || image.byteCount > remainingImageBytes) throw new QueueTerminalError('The saved hosted image could not be reopened.');
				remainingImageBytes -= image.byteCount;
				item = { ...item, providerData: { type: item.name, result: await this.loadHostedImage(state, image) } };
			}
			hosted.set(receipt.id, { messageId: String(message.id), item });
		}
		const unresolved = unresolvedToolCallIds(messages);
		for (const message of [...messages]) {
			if (!message.toolCallId || !unresolved.delete(message.toolCallId)) continue;
			let result = await this.recoverQueuedToolCall(message, state.rootAiRequest);
			if (result === undefined) {
				for (const view of this.views()) {
					result = await view.recoverToolCall?.(message, state.rootAiRequest);
					if (result !== undefined) break;
				}
			}
			if (result === undefined) continue;
			const error = toolResultErrorMessage(result);
			const toolState = error ? AI_MESSAGE_TOOL_STATE.error : AI_MESSAGE_TOOL_STATE.success;
			messages.push(await this.saveMessage(state, {
				role: AI_MESSAGE_ROLE.tool, content: `${message.toolName} ${error ? 'failed' : 'completed'}.`,
				toolName: message.toolName, toolCallId: message.toolCallId, toolState,
				contentJson: { state: toolState, arguments: recordValue(message.contentJson)?.arguments, result },
				metadata: { eventType: error ? 'tool_error' : 'tool_success', traceId: state.traceId, recovered: true },
			}));
		}
		const unresolvedIds = unresolvedToolCallIds(messages);
		const seen = new Set<string>();
		// Steering read before a retry stays in the resumed input; the turn's own prompt comes from the invocation.
		return withSavedFiles(messages.filter(message => message.role !== AI_MESSAGE_ROLE.system && (message.role !== AI_MESSAGE_ROLE.user || recordValue(message.metadata)?.eventType === 'steering')), seen, unresolvedIds, undefined, hosted);
	}

	/**
	 * Executes a prepared SDK run and persists assistant output, tools, and usage.
	 *
	 * @param prepared - Prepared run state.
	 * @param emit - Stream event sink, or a no-op for queued runs.
	 * @returns Completed run metadata.
	 */
	private async executePreparedRun(prepared: PreparedAgentRun, emit: agent.AgentEventSink): Promise<agent.AgentRunResult> {
		try { return await this.executePreparedAttempts(prepared, emit); }
		finally {
			// Tools release what outlives a call, such as background commands, however the run ends.
			await Promise.allSettled(prepared.invocation.tools.map(async tool => tool.close?.()));
		}
	}

	/** Runs the prepared turn on each provider attempt until one completes. */
	private async executePreparedAttempts(prepared: PreparedAgentRun, emit: agent.AgentEventSink): Promise<agent.AgentRunResult> {
		const { state } = prepared;
		const invocation = prepared.invocation;
		const instructions = invocation.instructions;
		const modelInput = invocation.input;
		/** Attached files are read here, after admission, never inside its transaction. */
		const providerInput = await resolveAgentFiles(modelInput);
		const resolvedAttempts = app().ai.resolveProviders(this.provider(), prepared.model);
		/** Compaction items and uploaded documents are only readable by the OpenAI account that made them. */
		const privateInput = modelInput.some(item => item.type === 'compaction') || sendsProviderFiles(providerInput);
		const nativeTools = invocation.tools.some(tool => tool.type === 'hosted_tool' || tool.type === 'computer');
		const privateHostedTool = invocation.tools.some(tool => tool.type === 'hosted_tool' &&
			['file_search', 'image_generation'].includes(String(recordValue(tool.providerData)?.type)));
		const recoveredAccount = state.recoveredHostedToolAccount;
		const attempts = resolvedAttempts.filter(attempt =>
			(!privateInput || attempt.provider === AI_PROVIDER.openai && attempt.model === prepared.model)
			&& (!nativeTools || attempt.supportsResponsesApi)
			&& (!privateHostedTool || attempt.provider === AI_PROVIDER.openai)
			&& (!recoveredAccount || hostedToolAccount(attempt) === recoveredAccount));
		if (recoveredAccount && attempts.length === 0) {
			throw new QueueTerminalError('AI hosted tool continuation requires its original provider account and model.');
		}
		for (const attempt of attempts) assertAIServiceTier(attempt.provider, prepared.serviceTier);
		const attemptFailures: AIProviderAttemptFailure[] = [];
		/** Messages that joined this run mid-turn, re-inserted on every later model call. */
		const steered: SteeredInput[] = [];
		this.#spokeAt = Date.now();

		const savePrompt = () => this.attachPromptRequestPayload(state, {
			instructions,
			input: modelInput,
			message: prepared.message,
			previousMessages: prepared.previousMessages,
		});
		if (this.#recorder) await this.#recorder.prompt(savePrompt); else await savePrompt();
		await emit(this.promptContextEvent(state, {
			instructions,
			input: modelInput,
			model: prepared.model,
		}));

		for (let index = 0; index < attempts.length; index++) {
			const attempt = attempts[index]!;
			const hasFallback = index < attempts.length - 1;
			const attemptStartMs = Date.now();
			let rateLimitLease: AIRateLimitLease | null = null;
			let sawStreamEvent = false;
			let completedModelTurn = false;
			let activeUsage: Usage | null = null;
			let attemptState: agent.AgentPersistenceState | null = null;
			let attemptSettled = false;
			let providerStarted = false;
			let toolEvents: AgentToolEvents | undefined;
			const responsePricing: Array<{ model?: string; serviceTier: string | null }> = [];
			// Model calls are counted per attempt; the SDK counts turns per run the same way.
			this.#modelCalls = 0;
			this.#readResponses = 0;
			this.#updateText = '';
			this.#responseTexts.clear();

			try {
				attemptState = await this.startTrackedAttempt(state, attempt, attemptStartMs, prepared.serviceTier);
				rateLimitLease = await this.acquireProviderCapacity(
					prepared,
					instructions,
					modelInput,
					attempt,
					attemptState,
				);

				const simulatedOutage = simulatedProviderOutage(attempt.provider);

				if (simulatedOutage) throw simulatedOutage;

				const executionState = attemptState;
				executionState.creditWallet = this.startsWithoutCredits() ? null : await this.#creditWallet();
				return await aiExecutionContext.run(executionState, async () => {
					providerStarted = true;
					const compactionHistory = new AgentCompactionHistory();
					const usageCheckpoint = state.rootAiRequest.operation === 'agents.run.queue'
						? this.queuedUsageCheckpoint(executionState, attempt, prepared.serviceTier)
						: undefined;
						/** Commits scoped image receipts before a sibling tool can interrupt this turn. */
						const checkpointImages = async (output: AgentInputItem[]): Promise<void> => {
							for (const item of output) {
								if (item.type === 'hosted_tool_call' && item.name === 'image_generation_call' && item.status === 'completed') {
									await lifecycle.checkpointOutput(item);
								}
							}
						};
					const runner = new Runner({
						model: attempt.model,
							modelProvider: compactionHistory.provider(
								app().ai.createAgentProvider(attempt, rateLimitLease, prepared.serviceTier),
								usageCheckpoint,
								this.views().some(view => view.storeHostedImage) ? checkpointImages : undefined,
							),
						modelSettings: {
							...modelSettingsForProvider(invocation.modelSettings, attempt.provider, prepared.serviceTier),
							retry: {
								maxRetries: 8,
								/** Retains completed tools in this SDK run; never restarts the whole agent. */
								policy: ({ error }) => {
									if (!completedModelTurn) return false;
									const delayMs = app().ai.providerTransport.requestRetryDelay(attempt, agentRateLimitError(error));
									return delayMs === null ? false : { retry: true, delayMs };
								},
							},
						},
						tracingDisabled: process.env.OPENAI_AGENTS_TRACING_DISABLED === 'true',
						traceIncludeSensitiveData: false,
						workflowName: this.workflowName,
						traceId: prepared.traceId,
						groupId: String(state.conversation.id),
						traceMetadata: this.traceMetadata(state.conversation),
					});
					const sdkContext = this.sdkContext(executionState, emit);
					const lifecycle = new AgentToolEvents(runner, { calling: item => this.toolCalledEvent(executionState, item),
						rawItem: event => {
							const outer = event.type === 'raw_model_stream_event' ? recordValue(event.data) : null;
							const raw = outer?.type === 'model' ? recordValue(outer.event) : outer;
							const item = recordValue(raw?.item);
							if (!hostedToolNameFromRawItem(item)) return null;
							// Read by the stream consumer mid-response, after the text before it.
							if (raw?.type === 'response.output_item.added') return { phase: 'calling', item: { rawItem: item, streamed: true } };
							if (raw?.type === 'response.output_item.done') return { phase: 'output', item: { rawItem: item } };
							return null;
						}, output: item => this.toolOutputEvent(executionState, item) }, emit);
					toolEvents = lifecycle;
					executionState.checkpointToolCall = rawItem => lifecycle.admitCall(rawItem);
					const sdkAgent = this.sdkAgent(invocation, attempt.model, (name, callId) =>
						lifecycle.admitCall({ type: 'computer_call', name, callId }));
					const stream = await runner.run(sdkAgent, providerInput, {
						stream: true,
						signal: AbortSignal.any([toolEvents.signal, ...this.#recorder ? [this.#recorder.signal] : []]),
						context: sdkContext,
						maxTurns: this.maxTurns,
						// The last turn already asked for a report; this covers a model that called a tool anyway.
						...this.reportAtTurnLimit && this.maxTurns !== null ? { errorHandlers: { maxTurns: () => ({ finalOutput: turnLimitReport(this.maxTurns!), includeInHistory: true }) } } : {},
						reasoningItemIdPolicy: 'preserve',
						// The SDK runs ahead of this stream consumer; waiting here for the previous response to be
						// read keeps steering, updates and tools saved in the order they happened.
						callModelInputFilter: async ({ modelData }) => {
							await this.untilResponseRead(this.#modelCalls);
							if (!this.#recorder) return this.pacedModelInput(modelData, ++this.#modelCalls);
							await lifecycle.checkpoint();
							return this.pacedModelInput(await this.steeredModelInput(executionState, modelData, steered), ++this.#modelCalls);
						},
					});

					activeUsage = stream.runContext.usage;
					let assistantText = '';
					let chatInputTokens: number | null = null;
					let responseContextPending = false;

					for await (const event of stream) {
						sawStreamEvent = true;
						if (event.type === 'raw_model_stream_event') {
							const outer = recordValue(event.data);
							const raw = outer?.type === 'model' ? recordValue(outer.event) : outer;
							if (attempt.supportsResponsesApi && raw?.type === 'response.output_item.added' && recordValue(raw.item)?.type === 'compaction') {
								await this.#recorder?.contextUsage({ model: attempt.model, windowTokens: this.contextWindowTokens(attempt.model), inputTokens: null, status: 'compacting' });
							} else if (responseContextPending && raw?.type === 'response.completed') {
								// The SDK can emit this raw frame twice after one normalized completion.
								responseContextPending = false;
								const response = recordValue(raw.response);
								if (response?.status === 'completed') {
									const compacted = Array.isArray(response.output) && response.output.some(item => recordValue(item)?.type === 'compaction');
									const reported = contextTokenCount(recordValue(response.usage)?.input_tokens);
									await this.#recorder?.contextUsage({ model: attempt.model, windowTokens: this.contextWindowTokens(attempt.model), inputTokens: compacted ? null : reported, status: compacted ? 'compacted' : 'measured' }, compacted);
								}
							} else if (!attempt.supportsResponsesApi && outer?.type === 'model') {
								chatInputTokens = contextTokenCount(recordValue(raw?.usage)?.prompt_tokens) ?? chatInputTokens;
							}
						}
						if (event.type === 'raw_model_stream_event' && event.data.type === 'response_done') {
							completedModelTurn = true;
							this.#readResponses += 1;
							this.#responseTexts.set(this.#readResponses, this.#updateText);
							this.#updateText = '';
							for (const release of this.#readWaiters.splice(0)) release();
							if (attempt.supportsResponsesApi) {
								responseContextPending = true;
							} else {
								await this.#recorder?.contextUsage({ model: attempt.model, windowTokens: this.contextWindowTokens(attempt.model), inputTokens: chatInputTokens, status: 'measured' });
								chatInputTokens = null;
							}
							const providerData = recordValue(event.data.response.providerData);
							responsePricing.push({
								...(typeof providerData?.model === 'string' ? { model: providerData.model } : {}),
								serviceTier: effectiveAIServiceTier(providerData?.service_tier, prepared.serviceTier),
							});
						}

						if (await toolEvents.consume(event)) continue;

						const streamEvent = await this.streamEventFromSdkEvent(executionState, event);

						if (!streamEvent) continue;

						if (streamEvent.type === 'text.delta') {
							assistantText += streamEvent.delta;
							this.#updateText += streamEvent.delta;
							this.#spokeAt = Date.now();
						}

						await emit(streamEvent);
					}

					await stream.completed;
					await toolEvents.drain();
					const streamFailure = app().ai.providerTransport?.requestFailure(attempt, null);
					if (streamFailure) throw streamFailure;
					const rawFinalOutput = this.finalOutputText(stream.finalOutput, assistantText);
					const finalResponseCitations = agentCitationsFromFinalModelResponse(stream.rawResponses);
					const citations = finalResponseCitations ?? normalizedAgentCitations(executionState.citations);

					for (const citation of citations) {
						if (!rememberAgentCitation(executionState.citations, citation)) continue;

						await emit({
							type: 'citation.added',
							citation,
						});
					}

					await this.completeTrackedAttempt(
						executionState,
						activeUsage,
						stream.lastResponseId ?? null,
						responsePricing,
						app().ai.providerTransport.reportedCost(attempt),
					);
					attemptSettled = true;

					const structuredOutput = this.structuredFinalOutput(stream.finalOutput);
					const finalOutput = agentMarkdownWithCitations(rawFinalOutput, citations);
					const outputMetadata = await this.afterFinalOutput(state, stream.finalOutput);
					const assistantMessage = await this.saveMessage(executionState, {
						role: AI_MESSAGE_ROLE.assistant,
						content: finalOutput,
						contentJson: {
							type: 'assistant_text',
							citations,
						},
						metadata: {
							eventType: 'assistant_message',
							traceId: prepared.traceId,
							lastResponseId: stream.lastResponseId ?? null,
						},
					});
					const contextInput = compactionHistory.continuation(stream.history)
						.filter(item => item.type !== 'computer_call' && item.type !== 'computer_call_result');
					const savedInput = this.views().some(view => view.storeHostedImage)
						? contextInput.filter(item => item.type !== 'hosted_tool_call' || item.name !== 'image_generation_call')
						: contextInput;
					const billing = await this.completeTrackedRun(state, {
						finalOutput,
						citations,
						lastResponseId: stream.lastResponseId ?? null,
						successfulAttemptAiRequestId: executionState.aiRequest.id ? String(executionState.aiRequest.id) : null,
						structuredOutput,
						outputMetadata,
						}, { model: attempt.model, account: compactionAccount(attempt), input: retainedModelInput(savedInput) });

					await emit({
						type: 'message.completed',
						id: String(assistantMessage.id),
						role: 'assistant',
						content: finalOutput,
						citations,
						createdAt: dateString(assistantMessage.createdAt),
					});

					return {
						conversationId: String(state.conversation.id),
						aiRequestId: state.aiRequest.id ? String(state.aiRequest.id) : null,
						traceId: prepared.traceId,
						usage: billing.usage,
						creditCost: billing.creditCost,
						costUSD: billing.costUSD,
						finalOutput,
					};
				});
			} catch (caught) {
				const restored = this.#recorder?.signal.reason instanceof JobRunStoppedError ? this.#recorder.signal.reason : toolEvents?.signal.reason ?? agentRateLimitError(caught);
				const failure = restored instanceof JobRunStoppedError ? restored : app().ai.providerTransport.requestFailure(attempt, restored);
				// Restarting a turn after streamed output/tools can repeat completed work.
				const error = failure instanceof AIProviderRetryError && sawStreamEvent ? new AIProviderStoppedError('outage', failure.providerCode, { ...failure.diagnostics, stopStage: 'stream-output' }) : failure;
				if (failure instanceof AIProviderRetryError && error instanceof AIProviderStoppedError) error.providerStarted = failure.providerStarted;
				if (attemptState && !attemptSettled) {
					await this.failTrackedAttempt(
						attemptState,
						activeUsage,
						providerStarted && (sawStreamEvent || completedModelTurn || !(error instanceof AIProviderBudgetDeniedError
							|| error instanceof BillingCreditsExhaustedError || error instanceof AIAllowanceExceededError)),
						error,
						responsePricing,
						app().ai.providerTransport.reportedCost(attempt),
					);
				}

				// Failover is only safe before the SDK has streamed anything: once
				// events arrive, tool calls and partial output may already be
				// persisted or visible, and replaying them would duplicate work.
				if (!(error instanceof JobRunStoppedError) && hasFallback && !sawStreamEvent && isFailoverableFailure(error)) {
					const details = openAIProviderError(error);

					attemptFailures.push({
						provider: attempt.provider,
						model: attempt.model,
						status: details.status,
						code: details.code,
						message: details.message,
						durationMs: Date.now() - attemptStartMs,
					});
					await this.recordProviderAttempts(state, attemptFailures);

					continue;
				}

				throw error;
			} finally {
				this.#readResponses = Number.POSITIVE_INFINITY;
				for (const release of this.#readWaiters.splice(0)) release();
				await toolEvents?.close();
				await app().ai.releaseRateLimit(rateLimitLease);
			}
		}

		// Unreachable: the final attempt always returns or throws above.
		throw new Error(`Unable to run ${this.agentName}: no provider attempt completed.`);
	}

	/**
	 * Creates the append-only request row for one SDK provider execution attempt.
	 *
	 * The logical root is reused by queue retries, while every provider attempt has
	 * its own immutable cost boundary. Tool children use this attempt as their
	 * parent so replayed or concurrent work cannot overwrite earlier spend.
	 *
	 * @param rootState - Logical run root and shared conversation state.
	 * @param attempt - Provider and model selected for this execution.
	 * @param startedAtMs - Attempt start timestamp in milliseconds.
	 * @param serviceTier - Requested tier retained alongside this attempt.
	 * @returns Persistence state scoped to the new provider attempt.
	 */
	private async startTrackedAttempt(
		rootState: agent.AgentPersistenceState,
		attempt: AIProviderAttempt,
		startedAtMs: number,
		serviceTier: AIServiceTier,
	): Promise<agent.AgentPersistenceState> {
		const aiRequest = await new (app().ai.models.request)({
			conversation: rootState.conversation,
			parentAiRequest: rootState.rootAiRequest,
			user: rootState.rootAiRequest.user,
			[app().ai.scopeField]: (rootState.rootAiRequest as unknown as Record<string, unknown>)[app().ai.scopeField],
			provider: attempt.provider,
			model: attempt.model,
			operation: 'agents.run.attempt',
			status: AI_REQUEST_STATUS.pending,
			request: {
				serviceTier,
				rootAiRequestId: rootState.rootAiRequest.id,
				traceId: rootState.traceId,
			},
			startedAt: new Date(startedAtMs),
			metadata: {
				agent: this.agentName,
				traceId: rootState.traceId,
				outcome: 'provider_attempt',
			},
		}).save();

		return {
			...rootState,
			aiRequest,
			nextSequence: await nextMessageSequence(rootState.conversation),
			model: attempt.model,
			startTimeMs: startedAtMs,
			metadata: { ...rootState.metadata },
			hostedToolUsage: {},
			hostedToolCallIds: new Set(),
			hostedToolAccount: hostedToolAccount(attempt),
			citations: [],
			toolArgumentsByCallId: {},
		};
	}

	/**
	 * Saves observed model spend before the queue runner can start application tools.
	 *
	 * The pending attempt keeps the priced subtotal if a worker dies. Normal
	 * completion writes the final SDK usage and cost to the same audit row.
	 */
	private queuedUsageCheckpoint(
		state: agent.AgentPersistenceState, attempt: AIProviderAttempt, requestedTier: AIServiceTier,
	): ProviderUsageCheckpoint {
		const observed = new Usage();
		const pricing: Array<{ model?: string; serviceTier: string | null }> = [];
		const hosted = { hostedToolUsage: {} as Record<string, number>, hostedToolCallIds: new Set<string>() };
		let started = 0;
		/** Persists a pending model request without losing the subtotal of calls already observed. */
		const beforeRequest = async (): Promise<void> => {
			started++;
			const previous = recordValue(state.aiRequest.response);
			if (!previous) return;
			state.aiRequest.assign({
				costUSD: null,
				response: {
					...previous,
					usage: { ...recordValue(previous.usage), requests: Math.max(started, observed.requests + 1) },
					cost: { ...recordValue(previous.cost), requestCostUSD: null },
				},
			});
			await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
		};
		/** Records the confirmed usage dimensions and keeps the total nullable while any model call remains unmeasured. */
		const received = async (response: ModelResponse): Promise<void> => {
			observed.add(response.usage);
			const providerData = recordValue(response.providerData);
			pricing.push({
				...(typeof providerData?.model === 'string' ? { model: providerData.model } : {}),
				serviceTier: effectiveAIServiceTier(providerData?.service_tier, requestedTier),
			});
			for (const item of response.output) {
				const raw = recordValue(item);
				const native = recordValue(raw?.providerData);
				const terminal = hostedToolCompleted(native) ? native : raw;
				const name = hostedToolNameFromRawItem(terminal);
				if (name && hostedToolCompleted(terminal)) recordHostedToolUsage(hosted, name, toolCallId(terminal, name), terminal);
			}
			const usage = agentRunUsage(observed);
			const entries = agentRequestCostUsageEntries(observed, pricing, requestedTier);
			const cost = agentAttemptCost(attempt.provider, state.model, usage, entries, hosted.hostedToolUsage,
				requestedTier, app().ai.providerTransport.reportedCost(attempt));
			const costUSD = observed.requests === started ? cost.costUSD : null;
			state.aiRequest.assign({
				response: agentAttemptResponse({ ...usage, requests: Math.max(usage.requests, started) }, entries, { ...cost, costUSD }, hosted.hostedToolUsage, {
					lastResponseId: response.responseId ?? null,
				}),
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				totalTokens: usage.totalTokens,
				reasoningTokens: usage.reasoningTokens,
				cachedTokens: usage.cachedTokens,
				cacheWriteTokens: usage.cacheWriteTokens,
				costUSD,
				knownCostUSD: cost.knownCostUSD,
			});
			await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
		};
		return { beforeRequest, received };
	}

	/**
	 * Finalizes one successful provider attempt before application side effects run.
	 *
	 * @param state - Attempt-scoped persistence state.
	 * @param sdkUsage - Complete Agents SDK usage for this attempt.
	 * @param lastResponseId - Last provider response id in the attempt.
	 * @param responsePricing - Per-response model and tier from the SDK.
	 * @param reportedCost - Authoritative cost from the observed provider transport.
	 */
	private async completeTrackedAttempt(
		state: agent.AgentPersistenceState,
		sdkUsage: Usage,
		lastResponseId: string | null,
		responsePricing: Array<{ model?: string; serviceTier: string | null }>,
		reportedCost: ProviderReportedCostSummary | null,
	): Promise<void> {
		const usage = agentRunUsage(sdkUsage);
		const requestUsageEntries = agentRequestCostUsageEntries(sdkUsage, responsePricing, recordValue(state.aiRequest.request)?.serviceTier);
		const cost = agentAttemptCost(
			state.aiRequest.provider,
			state.model,
			usage,
			requestUsageEntries,
			state.hostedToolUsage,
			recordValue(state.aiRequest.request)?.serviceTier,
			reportedCost,
		);

		state.aiRequest.assign({
			response: agentAttemptResponse(usage, requestUsageEntries, cost, state.hostedToolUsage, {
				lastResponseId,
			}),
			status: AI_REQUEST_STATUS.completed,
			completedAt: new Date(),
			durationMs: Date.now() - state.startTimeMs,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			totalTokens: usage.totalTokens,
			reasoningTokens: usage.reasoningTokens,
			cachedTokens: usage.cachedTokens,
			cacheWriteTokens: usage.cacheWriteTokens,
			costUSD: cost.costUSD,
			knownCostUSD: cost.knownCostUSD,
			errorCode: null,
			errorMessage: null,
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
	}

	/**
	 * Finalizes a failed provider attempt with every usage dimension observed.
	 *
	 * @param state - Attempt-scoped persistence state.
	 * @param sdkUsage - Partial SDK usage accumulated before failure.
	 * @param providerStarted - Whether execution crossed the provider boundary.
	 * @param error - Error that ended the attempt.
	 * @param responsePricing - Per-response model and tier received before failure.
	 * @param reportedCost - Authoritative cost received before failure.
	 */
	private async failTrackedAttempt(
		state: agent.AgentPersistenceState,
		sdkUsage: Usage | null,
		providerStarted: boolean,
		error: unknown,
		responsePricing: Array<{ model?: string; serviceTier: string | null }>,
		reportedCost: ProviderReportedCostSummary | null,
	): Promise<void> {
		const usage = sdkUsage ? agentRunUsage(sdkUsage) : emptyAgentRunUsage();
		const requestUsageEntries = sdkUsage ? agentRequestCostUsageEntries(sdkUsage, responsePricing, recordValue(state.aiRequest.request)?.serviceTier) : [];
		const hasBillableUsage = (reportedCost?.reportedRequestCount ?? 0) > 0 || (sdkUsage
			? hasBillableAgentAttemptUsage(sdkUsage, state.hostedToolUsage)
			: Object.values(state.hostedToolUsage).some(count => Number.isFinite(count) && count > 0));
		const cost = hasBillableUsage
			? agentAttemptCost(
				state.aiRequest.provider,
				state.model,
				usage,
				requestUsageEntries,
				state.hostedToolUsage,
				recordValue(state.aiRequest.request)?.serviceTier,
				reportedCost,
			)
			: emptyAgentAttemptCost(providerStarted);
		const message = error instanceof Error ? error.message : `Unable to run ${this.agentName}.`;

		state.aiRequest.assign({
			response: agentAttemptResponse(usage, requestUsageEntries, cost, state.hostedToolUsage, {
				error: message,
			}),
			status: AI_REQUEST_STATUS.failed,
			completedAt: new Date(),
			durationMs: Date.now() - state.startTimeMs,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			totalTokens: usage.totalTokens,
			reasoningTokens: usage.reasoningTokens,
			cachedTokens: usage.cachedTokens,
			cacheWriteTokens: usage.cacheWriteTokens,
			costUSD: cost.costUSD,
			knownCostUSD: cost.knownCostUSD,
			errorCode: inactivityFailureCode(error) ?? openAIProviderError(error).code,
			errorMessage: message,
			metadata: {
				...(state.aiRequest.metadata ?? {}),
				outcome: hasBillableUsage ? 'failed_after_provider_usage' : 'failed_without_reported_usage',
				providerStarted,
			},
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
	}

	/**
	 * Persists sanitized failed provider attempts for auditing and debugging.
	 *
	 * @param state - Active run persistence state.
	 * @param failures - Failed attempts collected so far.
	 */
	private async recordProviderAttempts(
		state: agent.AgentPersistenceState,
		failures: AIProviderAttemptFailure[],
	): Promise<void> {
		state.aiRequest.assign({
			metadata: {
				...(state.aiRequest.metadata ?? {}),
				providerAttempts: failures,
			},
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
	}

	/**
	 * Checks app allowance and reserves capacity for the attempt's first HTTP request.
	 *
	 * @param prepared - Prepared run state with an existing AiRequest row.
	 * @param instructions - System instructions sent to the SDK agent.
	 * @param input - Complete model input for token estimation.
	 * @param attempt - Provider attempt about to run.
	 * @param attemptState - Append-only request row for this provider execution.
	 * @returns Active provider rate-limit lease, or null when rate limiting is disabled.
	 */
	private async acquireProviderCapacity(
		prepared: PreparedAgentRun,
		instructions: string,
		input: AgentInputItem[],
		attempt: AIProviderAttempt,
		attemptState: agent.AgentPersistenceState,
	): Promise<AIRateLimitLease | null> {
		const operation = prepared.state.aiRequest.operation || 'agents.run.stream';
		const estimatedTokens = estimatedAgentRunTokens({ instructions, input });

		await app().ai.checkAllowance({
			provider: attempt.provider,
			endpoint: responsesRateLimitEndpoint(),
			model: attempt.model,
			operation,
			user: this.userId() || null,
			scope: this.scopeId() || null,
			aiRequest: prepared.state.rootAiRequest,
			estimatedTokens,
			usage: this.billableUsageCharge(),
			metadata: {
				agent: this.agentName,
				traceId: prepared.traceId,
				toolNames: prepared.invocation.toolDefinitions.map(tool => tool.name),
			},
		});

		const lease = await app().ai.acquireRateLimit({
			provider: attempt.provider,
			endpoint: responsesRateLimitEndpoint(),
			model: attempt.model,
			operation,
			estimatedTokens,
			aiRequest: attemptState.aiRequest,
		});

		try {
			await this.attachRateLimitBucket(attemptState, lease);
			return lease;
		} catch (error) {
			await app().ai.releaseRateLimit(lease);
			throw error;
		}
	}

	/**
	 * Stores the current provider bucket on the tracked request for audit/debugging.
	 *
	 * @param state - Active run persistence state.
	 * @param lease - Provider rate-limit lease returned by the AI service.
	 */
	private async attachRateLimitBucket(
		state: agent.AgentPersistenceState,
		lease: AIRateLimitLease | null,
	): Promise<void> {
		if (!lease?.bucket) return;

		state.aiRequest.assign({
			rateLimitBucket: lease.bucket,
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
	}

	/**
	 * Stores the exact system instructions and built SDK input used for a run.
	 *
	 * @param state - Active run persistence state.
	 * @param input - Prompt data sent to the Agents SDK runner.
	 */
	private async attachPromptRequestPayload(
		state: agent.AgentPersistenceState,
		input: {
			instructions: string;
			input: AgentInputItem[];
			message: string;
			previousMessages: agent.AgentModelInput;
		},
	): Promise<void> {
		const visibleInput = retainedModelInput(input.input.filter(item => item.type !== 'compaction' && item.type !== 'reasoning'));
		state.aiRequest.assign({
			request: {
				...(recordValue(state.aiRequest.request) ?? {}),
				message: input.message,
				previousMessages: retainedModelInput(input.previousMessages.filter(item => item.type !== 'compaction' && item.type !== 'reasoning')),
				instructions: input.instructions,
				input: visibleInput,
				prompt: promptMessagesForRequest(input.instructions, visibleInput),
			},
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
	}

	/**
	 * Builds the debug timeline event for the exact prompt sent to the SDK.
	 *
	 * @param state - Active run persistence state.
	 * @param input - System instructions, model input, and model name for the run.
	 * @returns Prompt-context stream event for the frontend timeline.
	 */
	private promptContextEvent(
		state: agent.AgentPersistenceState,
		input: {
			instructions: string;
			input: AgentInputItem[];
			model: string;
		},
	): Extract<agent.AgentStreamEvent, { type: 'prompt.context' }> {
		return {
			type: 'prompt.context',
			id: promptContextId(state.aiRequest.id, state.traceId),
			aiRequestId: state.aiRequest.id ? String(state.aiRequest.id) : null,
			traceId: state.traceId,
			model: input.model,
			createdAt: dateString(state.aiRequest.startedAt ?? state.aiRequest.createdAt),
			userMessageId: state.metadata.userMessageId ?? null,
			messages: promptContextMessages(input.instructions, input.input),
		};
	}

	/**
	 * Creates the pending provider request row and records the system message.
	 *
	 * @param input - Run metadata needed for persistence.
	 * @returns Persistence state for subsequent messages and completion.
	 */
	private async startTrackedRun(input: {
		conversation: AiConversation;
		invocation: PreparedAgentInvocation;
		message: string;
		model: string;
		traceId: string;
		transport: string;
	}): Promise<agent.AgentPersistenceState> {
		const toolDefinitions = input.invocation.toolDefinitions;
		const aiRequest = await new (app().ai.models.request)({
			conversation: input.conversation,
			parentAiRequest: this.context.parentAiRequestId ?? null,
			user: this.userId() || null,
			[app().ai.scopeField]: this.scopeId(),
			provider: AI_PROVIDER.openai,
			model: input.model,
			operation: input.transport === 'queue' ? 'agents.run.queue' : 'agents.run.stream',
			status: AI_REQUEST_STATUS.pending,
			costUSD: 0,
			knownCostUSD: 0,
			request: {
				message: input.message,
				model: input.model,
				tools: toolDefinitions.map(tool => tool.name),
				toolDefinitions,
				traceId: input.traceId,
			},
			metadata: {
				agent: this.agentName,
				traceId: input.traceId,
				transport: input.transport,
				...this.requesterId() ? { requestedBy: this.requesterId() } : {},
			},
			startedAt: new Date(),
		}).save();
		const state: agent.AgentPersistenceState = {
			conversation: input.conversation,
			rootAiRequest: aiRequest,
			aiRequest,
			nextSequence: await nextMessageSequence(input.conversation),
			model: input.model,
			traceId: input.traceId,
			startTimeMs: Date.now(),
			metadata: {},
			toolDefinitions,
			hostedToolUsage: {},
			hostedToolCallIds: new Set(),
			citations: [],
			toolArgumentsByCallId: {},
		};

		await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.system,
			content: input.invocation.instructions,
			contentJson: null,
			metadata: {
				eventType: 'system_instructions',
				traceId: input.traceId,
			},
		});

		return state;
	}

	/**
	 * Builds the run context object shared with local function tools.
	 *
	 * @param state - Active run persistence state.
	 * @param emit - Stream event sink, or no-op for queued runs.
	 * @returns Agents SDK run context.
	 */
	private sdkContext(state: agent.AgentPersistenceState, emit: agent.AgentEventSink): agent.AgentRunContext {
		return {
			...this.toolRunContext(state),
			userId: this.userId(),
			scopeId: this.scopeId(),
			[`${app().ai.scopeField}Id`]: this.scopeId(),
			conversationId: String(state.conversation.id),
			aiRequestId: state.aiRequest.id ? String(state.aiRequest.id) : null,
			rootAiRequestId: state.rootAiRequest.id ? String(state.rootAiRequest.id) : null,
			traceId: state.traceId,
			emitToolProgress: async progress => {
				await emit({
					type: 'tool.progress',
					id: progress.toolCallId,
					toolName: progress.toolName,
					progress: {
						id: `${progress.toolCallId}:${Date.now()}`,
						message: progress.message,
						current: progress.current,
						total: progress.total,
						data: progress.data,
						createdAt: new Date().toISOString(),
					},
				});
			},
		};
	}

	/**
	 * Converts an Agents SDK stream event into a application frontend stream event.
	 *
	 * @param state - Active run persistence state.
	 * @param event - SDK stream event.
	 * @returns Normalized stream event, or null when the event is not displayed.
	 */
	private async streamEventFromSdkEvent(state: agent.AgentPersistenceState, event: RunStreamEvent): Promise<agent.AgentStreamEvent | null> {
		if (event.type === 'raw_model_stream_event') {
			return await this.rawModelStreamEvent(state, event.data);
		}

		return null;
	}

	/**
	 * Converts raw model stream data into a persisted app stream event.
	 *
	 * @param state - Active run persistence state.
	 * @param data - Raw SDK model stream data.
	 * @returns Normalized stream event, or null when ignored.
	 */
	private async rawModelStreamEvent(state: agent.AgentPersistenceState, data: unknown): Promise<agent.AgentStreamEvent | null> {
		const outer = recordValue(data);
		const wrapped = outer?.type === 'model' && recordValue(outer.providerData)?.rawModelEventSource === 'openai-responses';
		const record = wrapped ? recordValue(outer.event) : outer;
		if (!record || wrapped && record.type === 'response.output_text.delta') return null;

		const citation = agentCitationFromStreamRecord(record);

		if (citation) {
			if (!rememberAgentCitation(state.citations, citation)) return null;

			return {
				type: 'citation.added',
				citation,
			};
		}

		if (record.type === 'response.reasoning_summary_text.done') {
			return await this.reasoningSummaryCompletedEvent(state, record);
		}

		return rawModelStreamRecordEvent(record, state.toolDefinitions);
	}

	/**
	 * Persists a completed reasoning summary and returns its stream event.
	 *
	 * @param state - Active run persistence state.
	 * @param record - Raw Responses reasoning summary completion event.
	 * @returns Reasoning summary completion event, or null when malformed.
	 */
	private async reasoningSummaryCompletedEvent(
		state: agent.AgentPersistenceState,
		record: Record<string, unknown>,
	): Promise<agent.AgentStreamEvent | null> {
		const id = reasoningSummaryEventId(record);
		const text = stringValue(record.text);

		if (!id || !text) return null;

		const message = await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.system,
			content: text,
			contentJson: {
				type: 'reasoning_summary',
				id,
				text,
			},
			metadata: {
				eventType: 'reasoning_summary',
				traceId: state.traceId,
			},
		});

		return {
			type: 'reasoning.summary.completed',
			id,
			text,
			createdAt: dateString(message.createdAt),
		};
	}

	/**
	 * Persists and emits a tool-call start event.
	 *
	 * @param state - Active run persistence state.
	 * @param item - SDK run item.
	 * @returns Tool calling event or final hosted-tool output event.
	 */
	private async toolCalledEvent(state: agent.AgentPersistenceState, item: unknown): Promise<agent.AgentStreamEvent | null> {
		const rawItem = rawItemFromRunItem(item);
		const toolName = hostedToolNameFromRawItem(rawItem) ?? stringValue(rawItem?.name) ?? localToolNameFromRawItem(rawItem) ?? 'unknown_tool';
		const callId = toolCallId(rawItem, toolName);
		const nativeComputer = rawItem?.type === 'computer_call';
		const argumentsValue = nativeComputer ? {} : toolArguments(rawItem);
		const toolDefinition = this.toolDefinition(state, toolName);

		rememberToolArguments(state, callId, argumentsValue);
		await this.saveProgressUpdate(state, (item as { streamed?: boolean }).streamed === true);

		if (hostedToolCompleted(rawItem)) {
			return await this.toolOutputEvent(state, item);
		}

		await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.tool,
			content: `${toolName} started.`,
			contentJson: {
				state: AI_MESSAGE_TOOL_STATE.calling,
				arguments: argumentsValue,
			},
			toolCallId: callId,
			toolName,
			toolState: AI_MESSAGE_TOOL_STATE.calling,
			metadata: {
				eventType: 'tool_calling',
				traceId: state.traceId,
				...(nativeComputer ? { nativeComputer: true } : {}),
			},
		});

		return {
			type: 'tool.calling',
			id: callId,
			toolName,
			arguments: argumentsValue,
			toolDefinition,
		};
	}

	/**
	 * Persists and emits a tool output event.
	 *
	 * @param state - Active run persistence state.
	 * @param item - SDK run item.
	 * @returns Tool success or error event.
	 */
	private async toolOutputEvent(state: agent.AgentPersistenceState, item: unknown): Promise<agent.AgentStreamEvent | null> {
		const rawItem = rawItemFromRunItem(item);
		const output = outputFromRunItem(item, rawItem);
		const hostedToolName = hostedToolNameFromRawItem(rawItem);
		const toolName = hostedToolName ?? stringValue(rawItem?.name) ?? outputToolName(rawItem) ?? localToolNameFromRawItem(rawItem) ?? 'unknown_tool';
		const callId = toolCallId(rawItem, toolName);
		const nativeComputer = rawItem?.type === 'computer_call' || rawItem?.type === 'computer_call_result';
		recordHostedToolUsage(state, hostedToolName, callId, rawItem);
		if (hostedToolName) {
			const receipts = state.hostedToolReceiptIds ??= new Set();
			if (receipts.has(callId)) return null;
			receipts.add(callId);
		}
		const fileSearch = toolName === 'file_search_call' ? fileSearchReceipt(rawItem, callId) : null;
		const argumentsValue = nativeComputer ? {} : fileSearch ? { queries: fileSearch.queries }
			: toolOutputArguments(state, callId, toolArguments(rawItem));
		const imageStore = toolName === 'image_generation_call' ? this.views().find(view => view.storeHostedImage)?.storeHostedImage : undefined;
		const parsedOutput = nativeComputer
			? computerScreenshotReceipt(rawItem, output)
			: imageStore
			? rawItem?.status === 'completed' ? await this.retainHostedImage(state, rawItem, output, callId, imageStore) : { status: 'error' }
			: fileSearch
			? { status: fileSearch.status === 'completed' ? 'success' : 'error', queries: fileSearch.queries, results: fileSearch.results ?? null }
			: parseToolOutput(output);
		const editError = rawItem?.type === 'apply_patch_call_output' && rawItem.status === 'failed'
			? stringValue(parsedOutput) ?? 'The file edit failed.'
			: null;
		const errorMessage = hostedToolErrorMessage(rawItem) ?? editError ?? toolResultErrorMessage(parsedOutput);
		const toolState = errorMessage ? AI_MESSAGE_TOOL_STATE.error : AI_MESSAGE_TOOL_STATE.success;
		const searchStatus = hostedToolName === 'web_search_call'
			? hostedSearchStatus(rawItem?.status ?? recordValue(rawItem?.providerData)?.status, argumentsValue, callId)
			: null;
		const imageStatus = imageStore ? hostedImageStatus(rawItem?.status ?? recordValue(rawItem?.providerData)?.status) : null;

		await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.tool,
			content: errorMessage ? `${toolName} failed.` : `${toolName} completed.`,
			contentJson: {
				state: toolState,
				arguments: argumentsValue,
				result: parsedOutput,
				...(rawItem?.type === 'shell_call_output' && typeof rawItem.maxOutputLength === 'number'
					? { maxOutputLength: rawItem.maxOutputLength } : {}),
			},
			toolCallId: callId,
			toolName,
			toolState,
			metadata: {
				eventType: errorMessage ? 'tool_error' : 'tool_success',
				traceId: state.traceId,
				...(nativeComputer ? { nativeComputer: true } : {}),
				...(searchStatus && state.hostedToolAccount ? { hostedSearchStatus: searchStatus, hostedToolAccount: state.hostedToolAccount } : {}),
				...(fileSearch && state.hostedToolAccount ? { hostedFileSearch: fileSearch, hostedToolAccount: state.hostedToolAccount } : {}),
				...(imageStatus && state.hostedToolAccount ? { hostedImageStatus: imageStatus, hostedToolAccount: state.hostedToolAccount } : {}),
			},
		});

		if (errorMessage) {
			return {
				type: 'tool.error',
				id: callId,
				toolName,
				arguments: argumentsValue,
				error: {
					message: errorMessage,
					details: parsedOutput,
				},
			};
		}

		return {
			type: 'tool.success',
			id: callId,
			toolName,
			arguments: argumentsValue,
			result: parsedOutput,
		};
	}

	/** Stores completed hosted output before publishing its small private reference. */
	private async retainHostedImage(state: agent.AgentPersistenceState, item: Record<string, unknown>, output: unknown, id: string,
		store: NonNullable<AgentViewKind['storeHostedImage']>) {
		const provider = recordValue(item.providerData) ?? item;
		const image = decodeHostedAgentImage(id, typeof output === 'string' ? output : provider.result,
			provider.output_format ?? provider.outputFormat, provider.revised_prompt ?? provider.revisedPrompt);
		if (!image || !state.conversation.id || !state.rootAiRequest.id) {
			throw new QueueTerminalError('The provider returned an invalid hosted image.');
		}
		try {
			const stored = await store(image, { conversationId: String(state.conversation.id), runId: String(state.rootAiRequest.id) });
			if (Buffer.byteLength(JSON.stringify(stored) ?? '') > 128 * 1024) throw new Error('Hosted image receipt is too large.');
			return { status: 'success', outputFormat: image.outputFormat, byteCount: image.bytes.length, stored };
		} catch {
			throw new QueueTerminalError('The provider image could not be retained.');
		}
	}

	/** Reconstitutes provider input from the validated file receipt after the original account is confirmed. */
	private async loadHostedImage(state: agent.AgentPersistenceState, image: HostedImageReceipt): Promise<string> {
		const view = this.views().find(candidate => candidate.storeHostedImage);
		if (!view?.loadHostedImage || !state.conversation.id || !state.rootAiRequest.id) {
			throw new QueueTerminalError('The saved hosted image could not be reopened.');
		}
		try {
			const bytes = await view.loadHostedImage(image, { conversationId: String(state.conversation.id), runId: String(state.rootAiRequest.id) });
			if (!matchesHostedImage(image, bytes)) throw new Error('The saved hosted image does not match its receipt.');
			return bytes.toString('base64');
		} catch {
			throw new QueueTerminalError('The saved hosted image could not be reopened.');
		}
	}

	/**
	 * Saves one normalized AI message and increments the persisted sequence.
	 *
	 * @param state - Active run persistence state.
	 * @param input - Message fields to persist.
	 * @returns Persisted message record.
	 */
	private async saveMessage(
		state: agent.AgentPersistenceState,
		input: {
			role: typeof AI_MESSAGE_ROLE[keyof typeof AI_MESSAGE_ROLE];
			content: string | null;
			contentJson: unknown | null;
			toolCallId?: string | null;
			toolName?: string | null;
			toolState?: AiMessageToolState | null;
			metadata: Record<string, unknown> | null;
		},
	): Promise<AiMessage> {
		const values = {
			conversation: state.conversation,
			aiRequest: state.rootAiRequest,
			user: entityRefId(state.rootAiRequest.user),
			[app().ai.scopeField]: entityRefId((state.rootAiRequest as unknown as Record<string, unknown>)[app().ai.scopeField]),
			role: input.role,
			sequence: state.nextSequence,
			content: input.content,
			contentJson: input.contentJson,
			toolCallId: input.toolCallId ?? null,
			toolName: input.toolName ?? null,
			toolState: input.toolState ?? null,
			provider: state.aiRequest.provider ?? AI_PROVIDER.openai,
			model: state.model,
			metadata: input.metadata,
		};
		/** Creates the saved message using its live identity when one was allocated. */
		const save = async (id?: string): Promise<AiMessage> => {
			const message = await new (app().ai.models.message)({ ...values, ...(id ? { id } : {}), sequence: state.nextSequence }).save();
			state.nextSequence += 1;
			return message;
		};
		return this.#recorder ? this.#recorder.message(state, input, save) : save();
	}

	/**
	 * Stores the provider-finalized logical run and settles its recursive cost tree.
	 *
	 * The attempt row is already durable before this method runs. Persisting the
	 * provider-finalized marker before credit settlement lets a queued retry resume
	 * settlement without making another provider request.
	 *
	 * @param state - Logical root persistence state.
	 * @param input - Final output and successful attempt identity.
	 * @param history - Provider continuation committed atomically with finalization.
	 * @returns Settled application-credit charge and recorded provider cost.
	 */
	private async completeTrackedRun(
		state: agent.AgentPersistenceState,
		input: {
			finalOutput: string;
			citations: AgentCitation[];
			lastResponseId: string | null;
			successfulAttemptAiRequestId: string | null;
			structuredOutput?: unknown;
			outputMetadata?: Record<string, unknown> | null;
		},
		history: { model: string; account: string | null; input: agent.AgentModelInput },
	): Promise<{ usage: agent.AgentRunUsage; creditCost: number | null; costUSD: number | null }> {
		const response = {
			finalOutput: input.finalOutput,
			citations: input.citations,
			lastResponseId: input.lastResponseId,
			traceId: state.traceId,
			providerFinalized: true,
			successfulAttemptAiRequestId: input.successfulAttemptAiRequestId,
			...(input.structuredOutput !== undefined ? { structuredOutput: input.structuredOutput } : {}),
			...(input.outputMetadata ? { outputMetadata: input.outputMetadata } : {}),
		};

		state.rootAiRequest.assign({
			response,
			status: AI_REQUEST_STATUS.pending,
			completedAt: null,
			durationMs: Date.now() - state.startTimeMs,
			inputTokens: null,
			outputTokens: null,
			totalTokens: null,
			reasoningTokens: null,
			cachedTokens: null,
			cacheWriteTokens: null,
			costUSD: 0,
			knownCostUSD: 0,
			errorCode: null,
			errorMessage: null,
			metadata: withoutOpenAIQuotaRetryMetadata(state.rootAiRequest.metadata),
		});

		/** Provider finalization cannot overwrite a concurrent stop or newer writer. */
		const save = () => state.rootAiRequest.setDb(app().ai.models.request.getDb()).save();
		if (this.#recorder) await this.#recorder.checkpoint(save, history); else await save();

		return await this.settleFinalizedTrackedRun(state);
	}

	/** Commits persisted run state and the reconnectable lifecycle event together. */
	private async recordRunStatus(status: import('./contracts/AgentConversationStream').AgentRunState['status'], save?: () => Promise<unknown>, error?: string): Promise<void> {
		if (this.#recorder) {
			let leftover: import('./contracts/AgentConversationStream').AgentSteeringMessage[] = [];
			try { leftover = await this.#recorder.status(status, save, error); }
			catch (failure) {
				if (status !== 'failed') throw failure;
				await this.#recorder.fail(error ?? 'Agent run failed.');
			}
			if (status === 'completed' || status === 'failed') await this.queueSteeringFollowups(leftover);
		}
		else await save?.();
	}

	/**
	 * Saves what the model told the person before starting a tool, so each update stays
	 * where it was said, between the tools around it, and is still there after a reload.
	 *
	 * @param state - Active run persistence state.
	 * @param streamed - Whether the stream consumer itself read this tool call.
	 */
	private async saveProgressUpdate(state: agent.AgentPersistenceState, streamed: boolean): Promise<void> {
		// The SDK starts a tool once the model's response is complete, which can be before this
		// stream consumer has read the response; wait for that, then take that response's text.
		// The consumer reads a response's end before its tool items, so this cannot deadlock.
		// A hosted tool the consumer itself read mid-response follows the text read so far.
		let content: string;
		if (streamed) {
			content = this.#updateText.trim();
			this.#updateText = '';
		} else {
			const response = this.#modelCalls;
			await this.untilResponseRead(response);
			content = (this.#responseTexts.get(response) ?? '').trim();
			this.#responseTexts.delete(response);
		}
		if (!content) return;
		await this.saveMessage(state, {
			role: AI_MESSAGE_ROLE.assistant,
			content,
			contentJson: { type: 'assistant_text', citations: [] },
			metadata: { eventType: 'assistant_update', traceId: state.traceId },
		});
	}

	/**
	 * Resolves once the stream consumer has read the given model call's response (or the attempt ended).
	 *
	 * @param response - Model call number in this attempt, from 1; 0 resolves at once.
	 */
	private async untilResponseRead(response: number): Promise<void> {
		while (this.#readResponses < response) await new Promise<void>(resolve => this.#readWaiters.push(resolve));
	}

	/**
	 * Adds one-call notes to the model's input: a request for a progress update when the
	 * person has heard nothing for `progressUpdateSeconds`, and, with `reportAtTurnLimit`,
	 * on the last allowed turn a request to stop and report. The SDK does not keep filter output, so notes never
	 * reach saved history.
	 *
	 * @param modelData - Input the SDK is about to send.
	 * @param call - This model call's number in the run, from 1.
	 * @returns Input with any notes appended.
	 */
	private pacedModelInput(modelData: { input: AgentInputItem[]; instructions?: string }, call: number): { input: AgentInputItem[]; instructions?: string } {
		const notes: string[] = [];
		if (this.reportAtTurnLimit && this.maxTurns !== null && call >= this.maxTurns) {
			notes.push(`This is the last step this turn may take (${this.maxTurns}). Do not call any tools. Tell the person what you finished, what is still left or unverified, and that they can say "continue" for you to carry on from here.`);
		} else if (call > 1 && this.progressUpdateSeconds !== null && Date.now() - this.#spokeAt >= this.progressUpdateSeconds * 1000) {
			const minutes = Math.max(1, Math.round((Date.now() - this.#spokeAt) / 60_000));
			notes.push(`The person has not heard from you for about ${minutes} minute${minutes === 1 ? '' : 's'}. Before any tool call, write one or two short sentences for them: what you have done since your last update and what you are doing now. Then carry on.`);
		}
		if (!notes.length) return modelData;
		return { ...modelData, input: [...modelData.input, ...notes.map(note => ({ type: 'message', role: AI_MESSAGE_ROLE.system, content: note }) as AgentInputItem)] };
	}

	/**
	 * Adds messages sent to the running turn before the model's next call.
	 *
	 * The SDK does not keep filter output, so every taken message is re-inserted
	 * at the position where it first arrived on each later call of this run.
	 *
	 * @param state - Attempt persistence state used for the saved user messages.
	 * @param modelData - Input the SDK is about to send.
	 * @param steered - Messages already taken by this run.
	 * @returns Input including every steering message.
	 */
	private async steeredModelInput(state: agent.AgentPersistenceState, modelData: { input: AgentInputItem[]; instructions?: string }, steered: SteeredInput[]): Promise<{ input: AgentInputItem[]; instructions?: string }> {
		const taken = await this.#recorder!.takeSteering();
		for (const steering of taken) {
			await this.saveMessage(state, {
				role: AI_MESSAGE_ROLE.user,
				content: steering.message,
				contentJson: null,
				metadata: { eventType: 'steering', traceId: state.traceId, ...steering.files?.length ? { files: steering.files } : {} },
			});
			for (const id of steering.files ?? []) this.#attachedFiles?.add(id);
			steered.push({ at: modelData.input.length, item: (await resolveAgentFiles([userInputMessage(agentUserContent(steering.message, steering.files))], undefined, this.#attachedFiles !== null))[0]! });
		}
		if (taken.length) await this.onSteered(taken);
		if (!steered.length) return modelData;
		const input = [...modelData.input];
		for (const [offset, entry] of steered.entries()) input.splice(Math.min(entry.at + offset, input.length), 0, entry.item);
		return { ...modelData, input };
	}

	/**
	 * Queues messages that arrived after the turn's last model call as normal followups.
	 *
	 * @param messages - Steering messages the finished turn did not read.
	 * @param clear - Whether the recorder may still remove them from the conversation.
	 */
	private async queueSteeringFollowups(messages: import('./contracts/AgentConversationStream').AgentSteeringMessage[], clear = true): Promise<void> {
		if (!messages.length) return;
		const conversationId = String(this.#recorder!.state.conversation.id);
		const queue = this.#recorder!.context?.job.queue;
		const Followup = this.constructor as new (context: TContext) => Agent<TContext>;
		for (const steering of messages) {
			await new Followup({ ...this.context, conversationId }).input(steering.message, steering.files).queue({ idempotencyKey: `steer:${steering.idempotencyKey}`, ...queue ? { queue } : {} });
		}
		// An interrupted recorder is closed to writes; the first followup's admission already replaced its steering.
		if (clear) await this.#recorder!.clearSteering(messages.map(steering => steering.idempotencyKey));
		await this.onSteered(messages, 'followup');
	}

	/** Steering an interrupted turn never read; it starts the next turn. */
	async #unreadSteering(): Promise<import('./contracts/AgentConversationStream').AgentSteeringMessage[]> {
		return this.#recorder ? this.#recorder.unreadSteering() : [];
	}

	/** Controls whether streamed events expose provider costs to this viewer. */
	protected exposeProviderCosts(): boolean { return false; }

	/** Aggregates provider usage; applications may extend this hook to settle their own credit ledger. */
	protected async settleUsage(rootAiRequest: AiRequest, _initialCharge: import('./contracts/AI').AIUsageCharge | null): Promise<{ run: import('./contracts/AiRequestRunCostSummary').AiRequestRunCostSummary; creditCost: number | null }> {
		const run = await app().ai.models.request.runCostSummary(String(rootAiRequest.id));
		if (!run) throw new Error('Tracked AI request tree is missing.');
		return { run, creditCost: null };
	}

	/**
	 * Settles and completes a root whose provider attempts are already durable.
	 *
	 * @param state - Logical root persistence state.
	 * @returns Recursive usage, settled credits, and complete provider cost.
	 */
	private async settleFinalizedTrackedRun(
		state: agent.AgentPersistenceState,
	): Promise<{ usage: agent.AgentRunUsage; creditCost: number | null; costUSD: number | null }> {
		const settlement = await this.settleUsage(state.rootAiRequest, this.billableUsageCharge());
		const run = settlement.run;
		const creditCost = settlement.creditCost ?? await this.#settleCredits(String(state.rootAiRequest.id), run.totalCostUSD);
		const usage: agent.AgentRunUsage = {
			requests: run.providerRequestCount,
			inputTokens: run.inputTokens,
			outputTokens: run.outputTokens,
			totalTokens: run.totalTokens,
			reasoningTokens: run.reasoningTokens,
			cachedTokens: run.cachedTokens,
			cacheWriteTokens: run.cacheWriteTokens,
		};
		const response = recordValue(state.rootAiRequest.response) ?? {};
		const lastResponseId = stringValue(response.lastResponseId);

		if (state.rootAiRequest.operation === 'agents.run.queue') {
			await this.beforeQueuedCompletion(state.rootAiRequest, state.conversation);
		}

		state.rootAiRequest.assign({
			status: AI_REQUEST_STATUS.completed,
			completedAt: new Date(),
			errorCode: null,
			errorMessage: null,
			costUSD: 0,
			knownCostUSD: 0,
			response: {
				...response,
				usage,
				cost: {
					rootCostUSD: run.rootCostUSD,
					childCostUSD: run.childCostUSD,
					totalCostUSD: run.totalCostUSD,
					requestCount: run.requestCount,
					providerRequestCount: run.providerRequestCount,
					unpricedRequestCount: run.unpricedRequestCount,
					creditCost,
				},
			},
		});

		await this.recordRunStatus('completed', async () => {
			await state.rootAiRequest.setDb(app().ai.models.request.getDb()).save();
			await this.touchConversation(state, {
				lastTraceId: state.traceId,
				lastResponseId,
				lastStatus: AI_REQUEST_STATUS.completed,
				lastError: null,
				nextRetryAt: null,
				retryUntil: null,
			});
		});

		return {
			usage,
			creditCost,
			costUSD: run.unpricedRequestCount > 0 ? null : run.totalCostUSD,
		};
	}


	/**
	 * Marks the tracked AI request as failed.
	 *
	 * @param state - Active run persistence state.
	 * @param message - Failure message to persist.
	 * @param errorCode - Provider error code, when available.
	 */
	private async failTrackedRun(
		state: agent.AgentPersistenceState,
		message: string,
		errorCode: string | null = null,
	): Promise<void> {
		state.aiRequest.assign({
			status: AI_REQUEST_STATUS.failed,
			completedAt: new Date(),
			durationMs: Date.now() - state.startTimeMs,
			errorCode,
			errorMessage: message,
			response: {
				...(recordValue(state.aiRequest.response) ?? {}),
				traceId: state.traceId,
				error: message,
			},
		});

		await state.aiRequest.setDb(app().ai.models.request.getDb()).save();
		await this.touchConversation(state, {
			lastTraceId: state.traceId,
			lastStatus: AI_REQUEST_STATUS.failed,
			lastError: message,
			nextRetryAt: null,
		});
	}

	/**
	 * Touches the conversation row so history sorting reflects the latest agent turn.
	 *
	 * Agent-owned scope metadata is reapplied on every update so lifecycle fields
	 * cannot erase the stable identity used by workflow-specific history lookups.
	 *
	 * @param state - Active run persistence state.
	 * @param metadata - Metadata fields to merge onto the conversation.
	 * @returns Nothing after the conversation metadata is persisted.
	 */
	private async touchConversation(state: agent.AgentPersistenceState, metadata: Record<string, unknown>): Promise<void> {
		state.conversation.assign({
			metadata: {
				...(state.conversation.metadata ?? {}),
				...this.conversationMetadata(),
				...metadata,
			},
		});

		await state.conversation.setDb(app().ai.models.conversation.getDb()).save();
	}

	/**
	 * Loads the previous conversation flow for prompt continuity.
	 *
	 * @param conversation - Conversation to read from.
	 * @param excludeAiRequestId - Current run request id to exclude when a queued run resumes.
	 * @returns Previous turns and tool events in provider-compatible input shape.
	 */
	protected async previousMessages(conversation: AiConversation, excludeAiRequestId: string | null = null): Promise<agent.AgentModelInput> {
		if (!conversation.id) return [];

		const messages = await app().ai.models.message
			.where('conversation', String(conversation.id))
			.orderBy('sequence', 'desc')
			.limit((this.maxPreviousMessages * 2) + 12)
			.all();
		const savedState = app().ai.conversations.enabled ? (await app().ai.models.conversation.findOrFail(conversation.id)).streamState : null;
		const pending = savedState?.pending ?? [];
		const model = this.resolvedModel();
		const saved = savedState?.contextCheckpoint;
		const checkpoint = saved?.model === model && saved.account && app().ai.resolveProviders(this.provider(), model)
			.some(attempt => attempt.model === model && compactionAccount(attempt) === saved.account) ? saved : null;
		const replayMessages = messages
			.reverse()
			.filter(message => (!excludeAiRequestId || entityRefId(message.aiRequest) !== excludeAiRequestId) && !pending.includes(entityRefId(message.aiRequest) ?? ''))
			.filter(message => !checkpoint || (message.sequence ?? 0) > checkpoint.throughSequence || checkpoint.excludedRequestIds.includes(entityRefId(message.aiRequest) ?? ''));
		const roots = [...new Set(replayMessages.map(message => entityRefId(message.aiRequest)).filter((id): id is string => Boolean(id)))];
		const Message = app().ai.models.message;
		const requestColumn = Message.getField('aiRequest').column;
		const sequenceColumn = Message.getField('sequence').column;
		const order: Array<Record<string, unknown>> = roots.length ? await Message.where('conversation', conversation.id).whereIn('aiRequest', roots).toKnex().select(requestColumn).min({ firstSequence: sequenceColumn }).groupBy(requestColumn) : [];
		const starts = new Map<string, number>(order.map(row => [String(row[requestColumn]), Number(row.firstSequence)]));
		replayMessages.sort((left, right) => (starts.get(entityRefId(left.aiRequest) ?? '') ?? left.sequence ?? 0) - (starts.get(entityRefId(right.aiRequest) ?? '') ?? right.sequence ?? 0) || (left.sequence ?? 0) - (right.sequence ?? 0));
		const unresolvedCallIds = unresolvedToolCallIds(replayMessages);
		const seenToolCallIds = new Set<string>();

		// Only this runtime writes the checkpoint; the provider validates its SDK items.
		const compactedInput = checkpoint?.input as agent.AgentModelInput | undefined;
		return [...compactedInput ?? [], ...withSavedFiles(replayMessages, seenToolCallIds, unresolvedCallIds, this.maxPreviousMessages)];
	}

	/**
	 * Builds the queue payload for a prepared background run.
	 *
	 * @param prepared - Prepared run state.
	 * @param serializedAgent - Versioned constructor-state envelope.
	 * @returns Queue-safe payload.
	 */
	private queuedRunPayload(
		prepared: PreparedAgentRun,
		serializedAgent: SerializedValueEnvelope,
	): agent.QueuedAgentRunPayload {
		return {
			agentName: this.agentName,
			agent: serializedAgent,
			message: prepared.message,
			...prepared.files.length ? { files: prepared.files } : {},
			metadata: this.queueMetadata(),
			conversationId: String(prepared.state.conversation.id),
			aiRequestId: prepared.state.aiRequest.id ? String(prepared.state.aiRequest.id) : null,
			traceId: prepared.traceId,
			model: prepared.model,
			serviceTier: prepared.serviceTier,
		};
	}

	/**
	 * Saves an opaque queue acknowledgement without overwriting concurrent worker progress.
	 * Both the producer and worker may record the same receipt; no lifecycle status is changed.
	 *
	 * @param state - Prepared or executing run whose request owns the receipt.
	 * @param jobId - Identifier acknowledged by the queue service.
	 */
	private async markQueued(state: agent.AgentPersistenceState, jobId: queue.QueueJobId): Promise<void> {
		// Transaction invariant: Concurrent receipt writers must merge current request/metadata JSON;
		// a producer acknowledging a fast job must not restore its stale pre-execution prompt.
		const current = await app().ai.models.request.getDb().transaction(transaction => ActiveRecord.withDb(transaction, async () => {
			const request = await app().ai.models.request.where('id', state.rootAiRequest.id).forUpdate().firstOrFail();
			request.assign({
				request: { ...(recordValue(request.request) ?? {}), queueJobId: jobId },
				metadata: { ...(request.metadata ?? {}), queueJobId: jobId },
			});
			return request.setDb(app().ai.models.request.getDb()).save();
		}));
		state.rootAiRequest = current;
		state.aiRequest = current;
	}

	/**
	 * Returns the public tool definition for a tool name.
	 *
	 * @param state - Active run carrying metadata derived from its configured tools.
	 * @param toolName - SDK or hosted tool name.
	 * @returns Public tool definition, or null when unavailable.
	 */
	private toolDefinition(state: agent.AgentPersistenceState, toolName: string): agent.AgentToolDefinition | null {
		return state.toolDefinitions.find(definition => definition.name === toolName) ?? null;
	}

	/**
	 * Returns the active user id as a string.
	 *
	 * @returns Active user id, or an empty string when unavailable.
	 */
	protected userId(): string {
		return contextIdentity(this.context.user);
	}

	/**
	 * Returns the active application scope id as a string.
	 *
	 * @returns Active application scope id.
	 */
	protected scopeId(): string {
		return contextIdentity(this.context.scope);
	}
}

/**
 * Restores local refusals wrapped as connection failures by the SDK: capacity deferrals, and
 * credit holds or run limits refused before a provider call.
 *
 * @param error - SDK or application failure from an agent turn.
 * @returns Original deferral or refusal, or the unchanged failure for normal handling.
 */
function agentRateLimitError(error: unknown): unknown {
	const seen = new Set<unknown>();
	let current = error;
	while (current instanceof Error && !seen.has(current)) {
		if (isQueueRetryLaterError(current) || current instanceof AIProviderStoppedError || current instanceof BillingCreditsExhaustedError || current instanceof AIAllowanceExceededError) return current;
		seen.add(current);
		current = current.cause;
	}
	return error;
}

/**
 * Builds frontend-safe metadata from the executable tools returned by an agent.
 *
 * @param tools - Executable tools configured for one agent invocation.
 * @returns Serializable definitions in provider tool order.
 */
function agentToolDefinitions(tools: agent.AgentTool[]): agent.AgentToolDefinition[] {
	return tools.map(tool => ({
		name: tool.name,
		title: tool.title,
		description: tool.description,
	}));
}

/** A steering message and the input position where it first reached the model. */
interface SteeredInput {
	at: number;
	item: AgentInputItem;
}

/**
 * Values required to run the real SDK request-preparation path and capture its
 * OpenAI Responses request at the model boundary.
 */
interface OpenAIResponseRequestPreview {
	/** Configured SDK Agent shared with live execution. */
	agent: SdkAgent<agent.AgentRunContext, AgentOutputType<unknown>>;

	/** Non-persisted SDK context used to evaluate request-time capabilities. */
	context: agent.AgentRunContext;

	/** Complete first-turn provider input. */
	input: agent.AgentModelInput;

	/** Maximum turns configured for the live run, or null for no turn ceiling. */
	maxTurns: number | null;

	/** OpenAI model name used for request defaults and the provider body. */
	model: string;

	/** Runner model settings shared with live execution. */
	modelSettings: ModelSettings;
}

/**
 * Captures the exact Responses request prepared by the Agents SDK Runner.
 *
 * The capturing model invokes the OpenAI provider's own request builder and
 * stops before transport. Awaiting the Runner is important because its request
 * preparation includes enabled-tool serialization, output-schema conversion,
 * and model-specific default settings.
 *
 * @param preview - Shared SDK Agent, input, context, and model configuration.
 * @returns JSON-safe `responses.create` request body.
 */
async function openAIResponseRequestBody(
	preview: OpenAIResponseRequestPreview,
): Promise<Record<string, unknown>> {
	const [{ OpenAIResponsesModel }, { default: OpenAI }] = await Promise.all([
		import('@openai/agents'),
		import('openai'),
	]);
	const requestCaptured = new Error('OpenAI request preview captured.');
	let requestBody: Record<string, unknown> | null = null;

	/**
	 * Request-only model that stops before the OpenAI transport call.
	 */
	class OpenAIRequestPreviewModel extends OpenAIResponsesModel {
		/**
		 * Captures the JSON body passed to the OpenAI Responses client.
		 *
		 * @param request - Complete ModelRequest prepared by the SDK Runner.
		 * @returns Async iterable that stops with the private capture sentinel.
		 */
		override async *getStreamedResponse(request: ModelRequest) {
			const built = this._buildResponsesCreateRequest(request, true);

			requestBody = JSON.parse(JSON.stringify(built.requestData)) as Record<string, unknown>;
			throw requestCaptured;
		}
	}

	const previewModel = new OpenAIRequestPreviewModel(
		new OpenAI({ apiKey: 'dry-run-request-preview' }),
		preview.model,
	);
	const runner = new Runner({
		model: preview.model,
		modelProvider: {
			/**
			 * Returns the request-capturing model instead of a transport model.
			 *
			 * @returns OpenAI Responses model that stops before network transport.
			 */
			async getModel() {
				return previewModel;
			},
		},
		modelSettings: preview.modelSettings,
		tracingDisabled: true,
		traceIncludeSensitiveData: false,
	});
	const stream = await runner.run(preview.agent, preview.input, {
		stream: true,
		context: preview.context,
		maxTurns: preview.maxTurns,
		reasoningItemIdPolicy: 'preserve',
	});

	try {
		await stream.completed;
	} catch (error) {
		if (error !== requestCaptured) throw error;
	}

	if (requestBody === null) {
		throw new Error('The Agents SDK did not prepare an OpenAI request preview.');
	}

	return requestBody;
}

/**
 * Accepts stream events when the caller does not need live output.
 */
async function noopAgentEventSink(): Promise<void> {}

/**
 * Raised when a user asks for an inaccessible agent conversation.
 */
export class AgentAuthorizationError extends Error {
	/**
	 * Creates an agent authorization error.
	 *
	 * @param message - Public error message.
	 */
	constructor(message: string) {
		super(message);
		this.name = 'AgentAuthorizationError';
	}
}

/**
 * Returns the next message sequence for a conversation.
 *
 * @param conversation - Conversation to append to.
 * @returns Next message sequence number.
 */
async function nextMessageSequence(conversation: AiConversation): Promise<number> {
	if (!conversation.id) return 1;

	const lastMessage = await app().ai.models.message
		.where('conversation', String(conversation.id))
		.orderBy('sequence', 'desc')
		.first();

	return (lastMessage?.sequence ?? 0) + 1;
}

/**
 * Normalizes link-field entity refs to their string id.
 *
 * @param value - Unknown entity reference value.
 * @returns Entity id string or null.
 */
function entityRefId(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (!value || typeof value !== 'object') return null;

	const id = (value as { id?: unknown }).id;

	return id === null || id === undefined ? null : String(id);
}

/**
 * Converts raw model stream records into text, reasoning, or hosted-tool events.
 *
 * @param record - Raw SDK model stream record.
 * @param toolDefinitions - Public tool definitions available to the active agent.
 * @returns Normalized stream event, or null when ignored.
 */
function rawModelStreamRecordEvent(record: Record<string, unknown>, toolDefinitions: agent.AgentToolDefinition[]): agent.AgentStreamEvent | null {
	if (record.type === 'response.reasoning_summary_text.delta') {
		const id = reasoningSummaryEventId(record);
		const delta = stringValue(record.delta);

		return id && delta ? { type: 'reasoning.summary.delta', id, delta } : null;
	}

	if (record.type !== 'response.output_text.delta' && record.type !== 'output_text_delta') {
		return rawHostedToolStreamEvent(record, toolDefinitions);
	}

	const delta = stringValue(record.delta);

	return delta ? { type: 'text.delta', delta } : null;
}

/**
 * Builds a stable timeline id for one reasoning summary stream item.
 *
 * @param record - Raw Responses reasoning summary stream event.
 * @returns Stable summary id, or null when the event has no item id.
 */
function reasoningSummaryEventId(record: Record<string, unknown>): string | null {
	const itemId = stringValue(record.item_id) || stringValue(record.itemId);
	const summaryIndex = typeof record.summary_index === 'number' ? record.summary_index : record.summaryIndex;

	if (!itemId) return null;

	return `${itemId}:${typeof summaryIndex === 'number' ? summaryIndex : 0}`;
}

/**
 * Converts raw Responses hosted-tool lifecycle events into tool-card updates.
 *
 * @param record - Raw hosted-tool stream record.
 * @param toolDefinitions - Public tool definitions available to the active agent.
 * @returns Normalized stream event, or null when ignored.
 */
function rawHostedToolStreamEvent(
	record: Record<string, unknown>,
	toolDefinitions: agent.AgentToolDefinition[],
): agent.AgentStreamEvent | null {
	const eventType = stringValue(record.type);
	const outputItem = recordValue(record.item);
	const outputItemToolName = hostedToolNameFromRawItem(outputItem);

	if (eventType === 'response.output_item.added' && outputItemToolName) {
		return {
			type: 'tool.calling',
			id: rawHostedToolItemCallId(outputItem, outputItemToolName),
			toolName: outputItemToolName,
			arguments: rawHostedToolItemArguments(outputItem),
			toolDefinition: toolDefinitions.find(definition => definition.name === outputItemToolName) ?? null,
		};
	}

	if (eventType === 'response.output_item.done' && outputItemToolName) {
		if (outputItemToolName === 'image_generation_call') return null;
		const callId = rawHostedToolItemCallId(outputItem, outputItemToolName);
		const status = stringValue(outputItem?.status);

		if (status === 'failed' || status === 'incomplete') {
			return {
				type: 'tool.error',
				id: callId,
				toolName: outputItemToolName,
				arguments: rawHostedToolItemArguments(outputItem),
				error: {
					message: `${outputItemToolName} ${status}.`,
					details: outputItem,
				},
			};
		}

		return {
			type: 'tool.success',
			id: callId,
			toolName: outputItemToolName,
			arguments: rawHostedToolItemArguments(outputItem),
			result: outputItem,
		};
	}

	const toolName = hostedToolNameFromRawEvent(eventType);

	if (!eventType || !toolName) return null;

	const callId = rawHostedToolCallId(record, toolName);
	const result = rawHostedToolResult(record);

	if (eventType.endsWith('.completed')) {
		return {
			type: 'tool.success',
			id: callId,
			toolName,
			result,
		};
	}

	if (eventType.endsWith('.failed')) {
		return {
			type: 'tool.error',
			id: callId,
			toolName,
			error: {
				message: 'The hosted tool failed.',
				details: result,
			},
		};
	}

	if (eventType.endsWith('.in_progress')) {
		return {
			type: 'tool.calling',
			id: callId,
			toolName,
			arguments: rawHostedToolArguments(record),
			toolDefinition: toolDefinitions.find(definition => definition.name === toolName) ?? null,
		};
	}

	return {
		type: 'tool.progress',
		id: callId,
		toolName,
		progress: {
			id: `${callId}:${eventType}`,
			message: rawHostedToolProgressMessage(eventType),
			data: rawHostedToolProgressData(record),
			createdAt: new Date().toISOString(),
		},
	};
}

/**
 * Extracts the raw model item from an Agents SDK run item.
 *
 * @param item - SDK run item.
 * @returns Raw model item record or null.
 */
function rawItemFromRunItem(item: unknown): Record<string, unknown> | null {
	const record = recordValue(item);

	return recordValue(record?.rawItem);
}

/**
 * Extracts a tool output payload from an Agents SDK run item.
 *
 * @param item - SDK run item.
 * @param rawItem - Raw model item record.
 * @returns Tool output payload.
 */
function outputFromRunItem(item: unknown, rawItem: Record<string, unknown> | null): unknown {
	const record = recordValue(item);

	if (record && 'output' in record && record.output !== undefined && record.output !== null) return record.output;
	if (rawItem && 'output' in rawItem && rawItem.output !== undefined && rawItem.output !== null) return rawItem.output;
	if (rawItem?.providerData) return rawItem.providerData;
	return rawItem;
}

/**
 * Returns a stable id for a tool call.
 *
 * @param rawItem - Raw SDK item.
 * @param fallback - Fallback id when the SDK item has no id.
 * @returns Stable tool call id.
 */
function toolCallId(rawItem: Record<string, unknown> | null, fallback: string): string {
	return stringValue(rawItem?.callId) || stringValue(rawItem?.call_id) || stringValue(rawItem?.id) || fallback;
}

/**
 * Reads the tool name from a function-call result when available.
 *
 * @param rawItem - Raw SDK item.
 * @returns Tool name or null.
 */
function outputToolName(rawItem: Record<string, unknown> | null): string | null {
	return stringValue(rawItem?.name);
}

/**
 * Extracts the best available tool arguments for local and hosted tool calls.
 *
 * @param rawItem - Raw SDK item.
 * @returns Tool arguments.
 */
function toolArguments(rawItem: Record<string, unknown> | null): unknown {
	const providerData = recordValue(rawItem?.providerData);
	const providerAction = providerData?.action ?? providerData?.query ?? providerData?.queries;

	return parseToolArguments(rawItem?.arguments ?? rawItem?.action ?? rawItem?.operation ?? providerAction ?? {});
}

/**
 * Remembers non-empty tool arguments from the call item for later output items.
 *
 * @param state - Active run persistence state.
 * @param callId - Stable tool call id.
 * @param value - Parsed argument payload from the SDK item.
 */
function rememberToolArguments(state: agent.AgentPersistenceState, callId: string, value: unknown): void {
	if (!hasToolArguments(value)) return;

	state.toolArgumentsByCallId[callId] = value;
}

/**
 * Returns output-item arguments, falling back to the matching call item.
 *
 * @param state - Active run persistence state.
 * @param callId - Stable tool call id.
 * @param value - Parsed output item argument payload.
 * @returns Best available arguments for the tool call.
 */
function toolOutputArguments(state: agent.AgentPersistenceState, callId: string, value: unknown): unknown {
	if (hasToolArguments(value)) {
		state.toolArgumentsByCallId[callId] = value;

		return value;
	}

	return state.toolArgumentsByCallId[callId] ?? value;
}

/**
 * Returns true when a parsed argument payload carries model-provided input.
 *
 * @param value - Parsed argument payload.
 * @returns True when the payload should replace existing arguments.
 */
function hasToolArguments(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	if (Array.isArray(value)) return value.length > 0;

	const record = recordValue(value);

	if (record) return Object.keys(record).length > 0;

	return true;
}

/**
 * Parses a tool-call arguments value when the SDK supplies JSON text.
 *
 * @param value - Unknown arguments value.
 * @returns Parsed arguments value.
 */
function parseToolArguments(value: unknown): unknown {
	if (typeof value !== 'string') return value ?? {};

	return parseJson(value) ?? value;
}

/**
 * Parses a function-tool output value into the result shape returned by the tool.
 *
 * @param value - Unknown tool output value.
 * @returns Parsed tool output value.
 */
function parseToolOutput(value: unknown): unknown { return normalizeAgentToolResult(value); }

/**
 * Returns a tool-level error message when the tool result reports one.
 *
 * @param value - Parsed tool output value.
 * @returns Error message or null.
 */
function toolResultErrorMessage(value: unknown): string | null {
	const record = recordValue(value);

	if (record?.status !== 'error') return null;

	return stringValue(record.message) ?? 'The tool failed.';
}

/**
 * Returns a hosted-tool error when the provider marks the call as failed.
 *
 * @param rawItem - Raw SDK item.
 * @returns Hosted tool error message or null.
 */
function hostedToolErrorMessage(rawItem: Record<string, unknown> | null): string | null {
	const status = stringValue(rawItem?.status);

	if (status !== 'failed' && status !== 'incomplete') return null;

	return `${stringValue(rawItem?.name) ?? localToolNameFromRawItem(rawItem) ?? 'Hosted tool'} ${status}.`;
}

/**
 * Returns true when a hosted tool call item already contains its final status.
 *
 * @param rawItem - Raw SDK item.
 * @returns True when the hosted tool has completed.
 */
function hostedToolCompleted(rawItem: Record<string, unknown> | null): boolean {
	const status = rawItem?.status;

	return hostedToolNameFromRawItem(rawItem) !== null
		&& (status === 'completed' || status === 'failed' || status === 'incomplete');
}

/**
 * Maps raw Responses hosted-tool event names to the normalized tool name.
 *
 * @param eventType - Raw event type.
 * @returns Hosted tool name or null.
 */
function hostedToolNameFromRawEvent(eventType: string | null): string | null {
	if (!eventType) return null;
	if (eventType.startsWith('response.web_search_call.')) return 'web_search_call';
	if (eventType.startsWith('response.file_search_call.')) return 'file_search_call';
	if (eventType.startsWith('response.image_generation_call.')) return 'image_generation_call';

	return null;
}

/**
 * Maps raw Responses output items to hosted tool names.
 *
 * @param item - Raw output item.
 * @returns Hosted tool name or null.
 */
function hostedToolNameFromRawItem(item: Record<string, unknown> | null): string | null {
	const type = stringValue(item?.type);

	if (type === 'web_search_call') return 'web_search_call';
	if (type === 'file_search_call') return 'file_search_call';
	if (type === 'image_generation_call') return 'image_generation_call';
	if (type === 'hosted_tool_call') return stringValue(item?.name);

	return null;
}

/**
 * Maps locally executed Responses items to the tool names the SDK exposes.
 *
 * @param item - Raw call or output item.
 * @returns Local tool name or null.
 */
function localToolNameFromRawItem(item: Record<string, unknown> | null): string | null {
	const type = stringValue(item?.type);

	if (type === 'shell_call' || type === 'shell_call_output') return 'shell';
	if (type === 'apply_patch_call' || type === 'apply_patch_call_output') return 'apply_patch';
	if (type === 'computer_call' || type === 'computer_call_result') return 'computer';

	return null;
}

/** Keeps the browser screenshot in the live SDK turn and exposes only its result status in the transcript. */
function computerScreenshotReceipt(item: Record<string, unknown>, output: unknown): { screenshot: true } | { status: 'error'; message: string } {
	const image = typeof output === 'string' ? output : recordValue(item.output)?.data;
	return typeof image === 'string' && (image.startsWith('data:image/png;base64,iVBORw0KGgo') || image.startsWith('iVBORw0KGgo'))
		? { screenshot: true }
		: { status: 'error', message: 'The browser did not supply a screenshot.' };
}

/**
 * Records one completed hosted provider-tool call on the active request.
 *
 * Web searches are recorded only for `search` actions because page opens are
 * included in history but are not separate billable calls. Other hosted tools
 * are retained so the pricing layer can either price them or mark the request
 * incomplete instead of silently omitting a provider charge.
 *
 * @param state - Active run persistence state.
 * @param toolName - Normalized hosted tool name.
	 * @param callId - Stable provider call id used to prevent duplicate billing.
 * @param rawItem - Completed raw provider tool item.
 */
function recordHostedToolUsage(
	state: Pick<agent.AgentPersistenceState, 'hostedToolUsage' | 'hostedToolCallIds'>,
	toolName: string | null,
	callId: string,
	rawItem: Record<string, unknown> | null,
): void {
	if (!toolName) return;
	if (state.hostedToolCallIds.has(callId)) return;

	if (toolName === 'web_search_call') {
		const providerData = recordValue(rawItem?.providerData);
		const action = recordValue(rawItem?.action) ?? recordValue(providerData?.action);

		if (stringValue(action?.type) !== 'search') return;
	}

	state.hostedToolCallIds.add(callId);
	state.hostedToolUsage[toolName] = (state.hostedToolUsage[toolName] ?? 0) + 1;
}

/**
 * Extracts a stable hosted-tool call id from a raw Responses output item.
 *
 * @param item - Raw output item.
 * @param toolName - Hosted tool name.
 * @returns Stable tool call id.
 */
function rawHostedToolItemCallId(item: Record<string, unknown> | null, toolName: string): string {
	return stringValue(item?.id) || stringValue(item?.call_id) || stringValue(item?.callId) || toolName;
}

/**
 * Extracts hosted-tool arguments from a raw Responses output item.
 *
 * @param item - Raw output item.
 * @returns Hosted tool arguments.
 */
function rawHostedToolItemArguments(item: Record<string, unknown> | null): unknown {
	return recordValue(item?.action) ?? item?.query ?? item?.queries ?? {};
}

/**
 * Extracts a stable hosted-tool call id from a raw Responses stream event.
 *
 * @param record - Raw stream event.
 * @param toolName - Hosted tool name.
 * @returns Stable tool call id.
 */
function rawHostedToolCallId(record: Record<string, unknown>, toolName: string): string {
	return stringValue(record.item_id)
		|| stringValue(record.itemId)
		|| stringValue(record.id)
		|| `${toolName}:${String(record.output_index ?? record.sequence_number ?? 'active')}`;
}

/**
 * Extracts hosted-tool arguments from a raw Responses stream event.
 *
 * @param record - Raw stream event.
 * @returns Hosted tool arguments.
 */
function rawHostedToolArguments(record: Record<string, unknown>): unknown {
	return recordValue(record.action) ?? recordValue(record.query) ?? {};
}

/**
 * Builds a compact hosted-tool result payload for raw completed events.
 *
 * @param record - Raw stream event.
 * @returns Compact hosted-tool result.
 */
function rawHostedToolResult(record: Record<string, unknown>): unknown {
	const item = recordValue(record.item);

	return item?.type === 'image_generation_call' ? compactHostedToolRecord(item) : item ?? compactHostedToolRecord(record);
}

/**
 * Builds compact progress data for hosted tools without large binary previews.
 *
 * @param record - Raw stream event.
 * @returns Compact progress data.
 */
function rawHostedToolProgressData(record: Record<string, unknown>): Record<string, unknown> {
	const data = compactHostedToolRecord(record);

	if ('partial_image_b64' in record) {
		data.hasPartialImage = true;
	}

	return data;
}

/**
 * Returns a user-facing hosted-tool progress message.
 *
 * @param eventType - Raw hosted-tool event type.
 * @returns Human-readable progress message.
 */
function rawHostedToolProgressMessage(eventType: string): string {
	if (eventType.includes('.searching')) return 'Searching the web';
	if (eventType.includes('.generating')) return 'Generating image';
	if (eventType.includes('.partial_image')) return 'Receiving image preview';

	return 'Using hosted tool';
}

/**
 * Copies safe scalar hosted-tool fields for progress and generic result views.
 *
 * @param record - Raw hosted-tool record.
 * @returns Compact record without large binary fields.
 */
function compactHostedToolRecord(record: Record<string, unknown>): Record<string, unknown> {
	const compact: Record<string, unknown> = {};

	for (const [key, value] of Object.entries(record)) {
		if (key === 'partial_image_b64') continue;
		if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
			compact[key] = value;
		}
	}

	return compact;
}

/**
 * Parses JSON and returns null when the input is not valid JSON.
 *
 * @param value - JSON string to parse.
 * @returns Parsed value or null.
 */
function parseJson(value: string): unknown | null {
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return null;
	}
}

/**
 * Creates a provider-compatible user message.
 *
 * @param content - Message text to send as user input.
 * @returns Agents SDK user message item.
 */
function userInputMessage(content: string | AgentUserContent[]): Extract<agent.AgentModelInputMessage, { role: 'user' }> {
	return {
		type: 'message',
		role: AI_MESSAGE_ROLE.user,
		content,
	} as Extract<agent.AgentModelInputMessage, { role: 'user' }>;
}

/**
 * Converts saved messages to model input, adding back the files attached to user messages.
 * Files stay named by media id until the run reads them.
 *
 * @param messages - Saved messages in conversation order.
 * @param seenToolCallIds - Tool calls already converted.
 * @param unresolvedCallIds - Calls that have no persisted terminal result.
 * @param limit - Most recent input items to keep.
 * @param hosted - Current delivery's native receipts bound to its original model connection.
 * @returns Provider-compatible input items.
 */
function withSavedFiles(messages: AiMessage[], seenToolCallIds: Set<string>, unresolvedCallIds: Set<string>, limit?: number, hosted?: Map<string, { messageId: string; item: AgentInputItem }>): AgentInputItem[] {
	const items = messages.flatMap(message => {
		const receipt = message.toolCallId ? hosted?.get(message.toolCallId) : undefined;
		if (receipt) return receipt.messageId === String(message.id) ? [receipt.item] : [];
		const converted = agentInputItemsFromAiMessage(message, seenToolCallIds, unresolvedCallIds);
		const attached = message.role === AI_MESSAGE_ROLE.user ? savedAgentFiles(message.metadata) : undefined;
		return attached ? converted.map(item => userInputMessage(agentUserContent(String((item as { content?: unknown }).content ?? ''), attached))) : converted;
	});
	return limit === undefined ? items : withoutOrphanedToolResults(items.slice(-limit));
}

/** Validates the bounded terminal action shape required by the Responses input format. */
function hostedSearchStatus(status: unknown, value: unknown, id: string): 'completed' | 'failed' | 'incomplete' | null {
	if (status !== 'completed' && status !== 'failed' && status !== 'incomplete') return null;
	const action = recordValue(value);
	if (!action || !['search', 'open_page', 'find_in_page'].includes(String(action.type)) ||
		!id || id === 'web_search_call' || id.length > 200 || Buffer.byteLength(JSON.stringify(action)) > 64 * 1024 ||
		(Array.isArray(action.sources) && action.sources.length > 100)) return null;
	return status;
}

/** Validates the provider record before storing or resubmitting an opaque file search receipt. */
function fileSearchReceipt(raw: Record<string, unknown> | null, id: string) {
	const provider = recordValue(raw?.providerData) ?? raw;
	const status = raw?.status;
	const queries = provider?.queries;
	const results = provider?.results;
	if (!id || id === 'file_search_call' || id.length > 200 ||
		(status !== 'completed' && status !== 'failed' && status !== 'incomplete') ||
		!Array.isArray(queries) || queries.some(query => typeof query !== 'string') ||
		(results != null && (!Array.isArray(results) || results.length > 50))) return null;
	const receipt = { status, queries: queries as string[], ...(Array.isArray(results) ? { results } : {}) } as const;
	return Buffer.byteLength(JSON.stringify(receipt)) <= 64 * 1024 ? receipt : null;
}

/** Recognizes terminal image outcomes that may be replayed as Responses items. */
function hostedImageStatus(value: unknown): 'completed' | 'failed' | 'incomplete' | null {
	return value === 'completed' || value === 'failed' || value === 'incomplete' ? value : null;
}

/** Rebuilds a privately bound Responses item from a terminal persisted tool row. */
function savedHostedReceipt(message: AiMessage): { id: string; account: string; item: AgentInputItem } | null {
	if (message.role !== AI_MESSAGE_ROLE.tool || !message.toolCallId) return null;
	const metadata = recordValue(message.metadata);
	const account = stringValue(metadata?.hostedToolAccount);
	const id = message.toolCallId;
	if (!account || !/^[a-f0-9]{64}$/u.test(account)) return null;
	if (message.toolName === 'file_search_call') {
		const receipt = fileSearchReceipt(recordValue(metadata?.hostedFileSearch), id);
		return receipt && { id, account, item: { type: 'hosted_tool_call', name: message.toolName, id, status: receipt.status,
			providerData: { type: 'file_search_call', queries: receipt.queries, results: receipt.results } } };
	}
	if (message.toolName === 'image_generation_call') {
		const status = hostedImageStatus(metadata?.hostedImageStatus);
		return status && { id, account, item: { type: 'hosted_tool_call', name: message.toolName, id, status,
			providerData: { type: message.toolName, result: null } } };
	}
	if (message.toolName !== 'web_search_call') return null;
	const action = recordValue(recordValue(message.contentJson)?.arguments);
	const status = hostedSearchStatus(metadata?.hostedSearchStatus, action, id);
	if (!status) return null;
	return { id, account, item: { type: 'hosted_tool_call', name: message.toolName, id, status,
		providerData: { type: 'web_search_call', action } } };
}

/** Input item types that open a tool call. */
const TOOL_CALL_ITEM_TYPES = new Set(['function_call', 'shell_call', 'apply_patch_call']);

/** Input item types that answer a tool call by its call id. */
const TOOL_RESULT_ITEM_TYPES = new Set(['function_call_result', 'shell_call_output', 'apply_patch_call_output']);

/**
 * Drops tool results whose call fell outside the replay window.
 *
 * The window keeps the most recent items, so its cut can land between a call
 * and its result (or between parallel calls and their results). The provider
 * rejects a result without its call ("No tool call found for function call
 * output"), so a result is kept only when its call is also in the window.
 *
 * @param items - Most recent replay items in conversation order.
 * @returns Items with every tool result preceded by its call.
 */
function withoutOrphanedToolResults(items: AgentInputItem[]): AgentInputItem[] {
	const calls = new Set<string>();

	return items.filter(item => {
		const record = item as { type?: unknown; callId?: unknown };
		const type = typeof record.type === 'string' ? record.type : '';
		const callId = typeof record.callId === 'string' ? record.callId : '';

		if (TOOL_CALL_ITEM_TYPES.has(type)) calls.add(callId);
		return !TOOL_RESULT_ITEM_TYPES.has(type) || calls.has(callId);
	});
}

/**
 * Creates a provider-compatible assistant message from persisted text.
 *
 * @param content - Assistant text stored from an earlier run.
 * @returns Agents SDK assistant message item.
 */
function assistantInputMessage(content: string): Extract<agent.AgentModelInputMessage, { role: 'assistant' }> {
	return {
		type: 'message',
		role: AI_MESSAGE_ROLE.assistant,
		status: 'completed',
		content: [
			{
				type: 'output_text',
				text: content,
			},
		],
	};
}

/**
 * Creates a provider-compatible system message for debug snapshots.
 *
 * @param content - System instruction text.
 * @returns Agents SDK system message item.
 */
function systemInputMessage(content: string): Extract<agent.AgentModelInputMessage, { role: 'system' }> {
	return {
		type: 'message',
		role: AI_MESSAGE_ROLE.system,
		content,
	};
}

/**
 * Converts one persisted conversation row into SDK input items.
 *
 * Tool result rows require a matching call item. When the original call row is
 * outside the replay window, the result row carries enough normalized data to
 * synthesize the call immediately before the result.
 *
 * @param message - Persisted conversation row.
 * @param seenToolCallIds - Tool call ids already emitted into the replay input.
 * @param unresolvedCallIds - Calls that have no persisted terminal result.
 * @returns Provider-compatible input items for the row.
 */
function agentInputItemsFromAiMessage(
	message: AiMessage,
	seenToolCallIds: Set<string>,
	unresolvedCallIds: Set<string>,
): AgentInputItem[] {
	if (message.metadata?.streamPartial === true) return [];
	if (message.role === AI_MESSAGE_ROLE.assistant) {
		return [assistantInputMessage(message.content ?? '')];
	}

	if (message.role === AI_MESSAGE_ROLE.user) {
		return [userInputMessage(message.content ?? '')];
	}

	if (message.role === AI_MESSAGE_ROLE.tool) {
		return toolInputItemsFromAiMessage(message, seenToolCallIds, unresolvedCallIds);
	}

	return [];
}

/**
 * Converts one persisted tool timeline row into SDK function-call input items.
 *
 * @param message - Persisted tool message.
 * @param seenToolCallIds - Tool call ids already emitted into the replay input.
 * @param unresolvedCallIds - Calls that have no persisted terminal result.
 * @returns Provider-compatible function call and result items for the row.
 */
function toolInputItemsFromAiMessage(
	message: AiMessage,
	seenToolCallIds: Set<string>,
	unresolvedCallIds: Set<string>,
): AgentInputItem[] {
	const content = recordValue(message.contentJson);
	const state = persistedToolState(message, content);
	const toolName = message.toolName || stringValue(content?.toolName);
	const callId = message.toolCallId || stringValue(content?.callId) || stringValue(content?.call_id);
	const argumentsValue = content?.arguments ?? {};

	if (!state || !toolName || !callId) return [];

	if (state === AI_MESSAGE_TOOL_STATE.calling) {
		seenToolCallIds.add(callId);

		return unresolvedCallIds.has(callId)
			? [
				toolCallInputItem(toolName, callId, argumentsValue),
				interruptedToolResultInputItem(toolName, callId),
			]
			: [toolCallInputItem(toolName, callId, argumentsValue)];
	}

	const items: AgentInputItem[] = [];

	if (!seenToolCallIds.has(callId)) {
		items.push(toolCallInputItem(toolName, callId, argumentsValue));
		seenToolCallIds.add(callId);
	}

	items.push(toolResultInputItem(toolName, callId, state, content, message));

	return items;
}

/**
 * Reads the normalized lifecycle state from a persisted tool row.
 *
 * @param message - Persisted tool message.
 * @param content - Parsed tool message payload.
 * @returns Normalized tool state, or null when unsupported.
 */
function persistedToolState(message: AiMessage, content: Record<string, unknown> | null): AiMessageToolState | null {
	const state = message.toolState ?? stringValue(content?.state);

	if (
		state === AI_MESSAGE_TOOL_STATE.calling
		|| state === AI_MESSAGE_TOOL_STATE.success
		|| state === AI_MESSAGE_TOOL_STATE.error
	) {
		return state;
	}

	return null;
}

/**
 * Builds the SDK input item representing a previous model tool call.
 *
 * @param name - Tool name shown to the model.
 * @param callId - Provider call id that links the call to its result.
 * @param argumentsValue - Tool arguments supplied by the model.
 * @returns Function-call input item accepted by the Agents SDK.
 */
function toolCallInputItem(name: string, callId: string, argumentsValue: unknown): AgentInputItem {
	const local = localToolCallInputItem(name, callId, argumentsValue);
	if (local) return local;

	return {
		type: 'function_call',
		callId,
		name,
		status: 'completed',
		arguments: serializedToolArguments(argumentsValue),
	};
}

/**
 * Builds the SDK input item representing a previous tool result.
 *
 * @param name - Tool name shown to the model.
 * @param callId - Provider call id that links the result to its call.
 * @param state - Persisted tool completion state.
 * @param content - Parsed persisted tool payload.
 * @param message - Persisted tool message.
 * @returns Function-result input item accepted by the Agents SDK.
 */
function toolResultInputItem(
	name: string,
	callId: string,
	state: AiMessageToolState,
	content: Record<string, unknown> | null,
	message: AiMessage,
): AgentInputItem {
	if (isLocalShellCall(name, content?.arguments)) {
		return shellResultInputItem(callId, state === AI_MESSAGE_TOOL_STATE.error ? null : content?.result, message.content || 'shell failed.',
			typeof content?.maxOutputLength === 'number' ? content.maxOutputLength : undefined);
	}
	if (isLocalPatchCall(name, content?.arguments)) {
		return patchResultInputItem(callId, state === AI_MESSAGE_TOOL_STATE.error ? 'failed' : 'completed', serializedToolValue(content && 'result' in content ? content.result : message.content ?? ''));
	}

	return {
		type: 'function_call_result',
		name,
		callId,
		status: 'completed',
		output: serializedToolOutput(name, state, content, message),
	};
}

/**
 * Restores a saved `shell` or `apply_patch` call as the native item the model produced.
 *
 * @param name - Saved tool name.
 * @param callId - Provider call id.
 * @param argumentsValue - Saved shell action or patch operation.
 * @returns Native call item, or null for ordinary function tools.
 */
function localToolCallInputItem(name: string, callId: string, argumentsValue: unknown): AgentInputItem | null {
	if (isLocalShellCall(name, argumentsValue)) return { type: 'shell_call', callId, status: 'completed', action: argumentsValue as ShellCallItem['action'] };
	if (isLocalPatchCall(name, argumentsValue)) return { type: 'apply_patch_call', callId, status: 'completed', operation: argumentsValue as ApplyPatchCallItem['operation'] };

	return null;
}

/** Recognizes a saved native shell call by its name and command list. */
function isLocalShellCall(name: string, argumentsValue: unknown): boolean {
	return name === 'shell' && Array.isArray(recordValue(argumentsValue)?.commands);
}

/** Recognizes a saved native patch call by its name and operation type. */
function isLocalPatchCall(name: string, argumentsValue: unknown): boolean {
	return name === 'apply_patch' && typeof recordValue(argumentsValue)?.type === 'string' && typeof recordValue(argumentsValue)?.path === 'string';
}

/**
 * Builds a native shell result, or one failed command when no output was saved.
 *
 * @param callId - Provider call id.
 * @param result - Saved command outputs.
 * @param failure - Text used when the call failed or has no saved output.
 * @param maxOutputLength - Saved limit sent with the native command output.
 * @returns Shell output item.
 */
function shellResultInputItem(callId: string, result: unknown, failure: string, maxOutputLength?: number): AgentInputItem {
	const output = Array.isArray(result) ? result as ShellCallResultItem['output'] : [{ stdout: '', stderr: failure, outcome: { type: 'exit' as const, exitCode: null } }];

	return { type: 'shell_call_output', callId, output, ...(maxOutputLength === undefined ? {} : { maxOutputLength }) };
}

/**
 * Builds a native patch result.
 *
 * @param callId - Provider call id.
 * @param status - Whether the edit was applied.
 * @param output - Editor message.
 * @returns Patch output item.
 */
function patchResultInputItem(callId: string, status: 'completed' | 'failed', output: string): AgentInputItem {
	return { type: 'apply_patch_call_output', callId, status, output };
}

/**
 * Builds a synthetic result that closes an interrupted persisted function call.
 *
 * The result is supplied only to future model turns. The tool is not executed
 * again automatically because a partially completed tool may have side effects.
 *
 * @param name - Persisted function tool name.
 * @param callId - Provider call id that must receive a matching output.
 * @returns Provider-compatible error result for the interrupted call.
 */
function interruptedToolResultInputItem(name: string, callId: string): AgentInputItem {
	if (name === 'shell') return shellResultInputItem(callId, null, INTERRUPTED_TOOL_CALL_MESSAGE);
	if (name === 'apply_patch') return patchResultInputItem(callId, 'failed', INTERRUPTED_TOOL_CALL_MESSAGE);

	return {
		type: 'function_call_result',
		name,
		callId,
		status: 'completed',
		output: serializedToolValue({
			status: 'error',
			message: INTERRUPTED_TOOL_CALL_MESSAGE,
		}),
	};
}

/**
 * Serializes model-provided tool arguments for SDK replay.
 *
 * @param value - Persisted arguments payload.
 * @returns JSON argument string expected by function-call items.
 */
function serializedToolArguments(value: unknown): string {
	if (typeof value === 'string') return value;

	return serializedToolValue(value ?? {});
}

/**
 * Serializes stored tool output for SDK replay.
 *
 * @param name - Tool name used for fallback error text.
 * @param state - Persisted tool completion state.
 * @param content - Parsed persisted tool payload.
 * @param message - Persisted tool message.
 * @returns Tool output string for a function-result item.
 */
function serializedToolOutput(
	name: string,
	state: AiMessageToolState,
	content: Record<string, unknown> | null,
	message: AiMessage,
): string {
	const result = content && 'result' in content ? content.result : message.content ?? '';

	if (name === 'view_image' && toolResultErrorMessage(result)) {
		return serializedToolValue(result);
	}
	if (state === AI_MESSAGE_TOOL_STATE.error) {
		return serializedToolValue({
			status: 'error',
			message: message.content || `${name} failed.`,
			result,
		});
	}

	return serializedToolValue(result);
}

/**
 * Safely serializes a tool payload for model replay and debug display.
 *
 * @param value - Tool payload to serialize.
 * @returns JSON text, plain string value, or a string fallback.
 */
function serializedToolValue(value: unknown): string {
	if (typeof value === 'string') return value;

	try {
		return JSON.stringify(value ?? {});
	} catch {
		return String(value);
	}
}

/**
 * Builds the complete debug prompt array stored with an AI request.
 *
 * @param instructions - System instructions configured on the SDK agent.
 * @param input - Provider-compatible runner input.
 * @returns Prompt messages for request auditing.
 */
function promptMessagesForRequest(instructions: string, input: AgentInputItem[]): AgentInputItem[] {
	return [
		systemInputMessage(instructions),
		...input,
	];
}

/** Keeps readable prompt parts and excludes inline raster bytes from stored requests and continuations. */
function retainedModelInput(input: AgentInputItem[]): AgentInputItem[] {
	return input.map(item => {
		if (!('role' in item) || item.role !== 'user' || !Array.isArray(item.content)) return item;
		const content = item.content.map(part =>
			part.type === 'input_image' && typeof part.image === 'string' && part.image.startsWith('data:')
				? { type: 'input_text' as const, text: '(Private image from an earlier request.)' }
				: part);
		return { ...item, content };
	});
}

/**
 * Builds frontend prompt-context messages from provider-compatible input items.
 *
 * @param instructions - System instructions configured on the SDK agent.
 * @param input - Provider-compatible runner input.
 * @returns Role-tagged text messages for the debug UI.
 */
function promptContextMessages(instructions: string, input: AgentInputItem[]): agent.AgentPromptContextMessage[] {
	return promptMessagesForRequest(instructions, input)
		.map(promptContextMessageFromInputItem)
		.filter((message): message is agent.AgentPromptContextMessage => message !== null);
}

/**
 * Converts one SDK input item into a prompt-context text message when possible.
 *
 * @param item - Provider-compatible input item.
 * @returns Frontend prompt-context message, or null for unsupported items.
 */
function promptContextMessageFromInputItem(item: AgentInputItem): agent.AgentPromptContextMessage | null {
	const record = recordValue(item);

	if (!record) return null;

	const toolMessage = promptContextMessageFromToolItem(record);

	if (toolMessage) return toolMessage;

	const role = record?.role;

	if (
		role !== AI_MESSAGE_ROLE.system
		&& role !== AI_MESSAGE_ROLE.user
		&& role !== AI_MESSAGE_ROLE.assistant
		&& role !== AI_MESSAGE_ROLE.tool
	) {
		return null;
	}

	const content = inputContentText(record.content);

	if (content === null) return null;

	return {
		role,
		content,
	};
}

/**
 * Converts SDK tool input items into readable prompt-context messages.
 *
 * @param item - Provider-compatible tool input item.
 * @returns Tool prompt-context message, or null when the item is not a tool.
 */
function promptContextMessageFromToolItem(item: Record<string, unknown>): agent.AgentPromptContextMessage | null {
	const type = item.type;

	if (type === 'function_call') {
		const name = stringValue(item.name) || 'unknown_tool';

		return {
			role: AI_MESSAGE_ROLE.tool,
			content: [
				`Tool call: ${name}`,
				`Call ID: ${stringValue(item.callId) || stringValue(item.call_id) || 'unknown'}`,
				'Arguments:',
				promptPayloadText(item.arguments),
			].join('\n'),
		};
	}

	if (type === 'function_call_result') {
		const name = stringValue(item.name) || 'unknown_tool';

		return {
			role: AI_MESSAGE_ROLE.tool,
			content: [
				`Tool result: ${name}`,
				`Call ID: ${stringValue(item.callId) || stringValue(item.call_id) || 'unknown'}`,
				'Output:',
				promptPayloadText(item.output),
			].join('\n'),
		};
	}

	if (type === 'hosted_tool_call') {
		const name = stringValue(item.name) || 'hosted_tool';
		const output = item.output === undefined ? null : ['Output:', promptPayloadText(item.output)].join('\n');

		return {
			role: AI_MESSAGE_ROLE.tool,
			content: [
				`Hosted tool: ${name}`,
				`Status: ${stringValue(item.status) || 'unknown'}`,
				'Arguments:',
				promptPayloadText(item.arguments),
				output,
			].filter((line): line is string => line !== null).join('\n'),
		};
	}

	return null;
}

/**
 * Converts provider message content into readable text for debugging.
 *
 * @param value - String or content-part array from an SDK message.
 * @returns Readable text, or null when no text can be extracted.
 */
function inputContentText(value: unknown): string | null {
	if (typeof value === 'string') return value;

	if (!Array.isArray(value)) return null;

	const text = value
		.map(inputContentPartText)
		.filter((part): part is string => part !== null)
		.join('\n');

	return text || null;
}

/**
 * Converts one provider content part into readable text.
 *
 * @param value - Unknown content part.
 * @returns Text extracted from the content part, or null when unsupported.
 */
function inputContentPartText(value: unknown): string | null {
	const part = recordValue(value);

	if (!part) return null;
	if (typeof part.text === 'string') return part.text;
	if (typeof part.refusal === 'string') return part.refusal;
	if (typeof part.transcript === 'string') return part.transcript;

	return null;
}

/**
 * Converts an arbitrary prompt payload into readable debug text.
 *
 * @param value - Unknown prompt payload.
 * @returns Human-readable prompt payload text.
 */
function promptPayloadText(value: unknown): string {
	const content = inputContentText(value);

	if (content !== null) return prettyJsonText(content);

	if (value === undefined) return '{}';

	return prettyJsonText(value);
}

/**
 * Pretty-prints JSON strings and objects without truncating prompt content.
 *
 * @param value - Unknown payload value.
 * @returns Readable JSON or scalar text.
 */
function prettyJsonText(value: unknown): string {
	if (typeof value === 'string') {
		const parsed = parseJson(value);

		if (parsed !== null) return prettyJsonText(parsed);

		return value;
	}

	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

/**
 * Estimates the provider token cost for a full agent run before usage is known.
 *
 * @param input - System instructions and complete SDK input.
 * @returns Non-zero token estimate for rate-limit reservations.
 */
function estimatedAgentRunTokens(input: { instructions: string; input: AgentInputItem[] }): number {
	const text = [
		input.instructions,
		...promptContextMessages('', input.input).map(message => message.content),
	].join('\n');

	return estimateTokensFromText(text);
}

/**
 * Converts the SDK final output value into text for persistence and display.
 *
 * @param finalOutput - SDK final output.
 * @param streamedText - Text collected from streaming deltas.
 * @returns Final output text.
 */
/**
 * What a turn says when it reaches `maxTurns` still calling tools.
 *
 * @param maxTurns - The agent's turn ceiling.
 * @returns A short report the person can continue from.
 */
function turnLimitReport(maxTurns: number): string {
	return `I stopped after ${maxTurns} steps, the most one turn may take, before I finished. Say "continue" and I'll carry on from where I stopped.`;
}

function defaultAgentFinalOutputText(finalOutput: unknown, streamedText: string): string {
	if (typeof finalOutput === 'string' && finalOutput.trim()) return finalOutput;

	return streamedText.trim();
}

/**
 * Converts SDK usage into the app's normalized usage summary.
 *
 * @param usage - Agents SDK usage object.
 * @returns Normalized usage summary.
 */
function agentRunUsage(usage: Usage): agent.AgentRunUsage {
	const cacheWrite12hTokens = sumTokenDetails(usage.inputTokensDetails, 'cache_write_12h_tokens');
	return {
		requests: usage.requests,
		inputTokens: numberOrNull(usage.inputTokens),
		outputTokens: numberOrNull(usage.outputTokens),
		totalTokens: numberOrNull(usage.totalTokens),
		reasoningTokens: sumTokenDetails(usage.outputTokensDetails, 'reasoning_tokens'),
		cachedTokens: sumTokenDetails(usage.inputTokensDetails, 'cached_tokens'),
		cacheWriteTokens: sumTokenDetails(usage.inputTokensDetails, 'cache_write_tokens'),
		...(cacheWrite12hTokens === null ? {} : { cacheWrite12hTokens }),
	};
}

/**
 * Normalizes the SDK's individual provider-request usage for accurate pricing.
 *
 * @param usage - Agents SDK aggregate usage object.
 * @param responsePricing - Terminal response metadata in SDK request order.
 * @param requestedTier - Saved selection used only for legacy Standard fallback.
 * @returns Individual request entries with cached-input details preserved.
 */
function agentRequestCostUsageEntries(usage: Usage, responsePricing: Array<{ model?: string; serviceTier: string | null }>, requestedTier: unknown): AIRequestCostUsageEntry[] {
	return (usage.requestUsageEntries ?? []).map((entry, index) => ({
		...(responsePricing.length === usage.requestUsageEntries?.length ? responsePricing[index] : { serviceTier: effectiveAIServiceTier(undefined, requestedTier) }),
		inputTokens: numberOrNull(entry.inputTokens),
		outputTokens: numberOrNull(entry.outputTokens),
		cachedTokens: tokenDetailValue(entry.inputTokensDetails, 'cached_tokens'),
		cacheWriteTokens: tokenDetailValue(entry.inputTokensDetails, 'cache_write_tokens'),
		cacheWrite12hTokens: tokenDetailValue(entry.inputTokensDetails, 'cache_write_12h_tokens'),
		...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
	}));
}

/** Cost completeness and priced portions for one append-only agent attempt. */
interface AgentAttemptCost {
	/** Model-token cost, or null when provider usage cannot be priced safely. */
	modelCostUSD: number | null;
	/** Known hosted provider-tool fees. */
	hostedToolCostUSD: number;
	/** Hosted tools without a trusted local pricing rule. */
	unpricedHostedToolUsage: Record<string, number>;
	/** Known provider-cost subtotal retained even when the complete cost is unavailable. */
	knownCostUSD: number;
	/** Complete attempt cost, or null when any billable portion is unknown. */
	costUSD: number | null;
	/** Usage basis used for model-token pricing. */
	pricingUsage: 'per_request' | 'single_request_aggregate' | 'provider_reported' | 'known_zero' | 'unpriced_incomplete';
	/** Optional source and coverage for billed provider totals. */
	reportedCost?: ProviderReportedCostSummary;
}

/**
 * Prices one agent attempt only when its provider and usage granularity are safe.
 *
 * Long-context and cache-write charges apply per provider request. Multiple SDK
 * requests therefore require a complete request-usage entry set; aggregate
 * fallback is accepted only for exactly one request.
 *
 * @param provider - Provider that executed the attempt.
 * @param model - Provider model used by the attempt.
 * @param usage - Aggregate attempt usage.
 * @param requestUsageEntries - Per-provider-request usage entries.
 * @param hostedToolUsage - Completed hosted provider-tool calls.
 * @param requestedTier - Saved selection used for single-request Standard fallback.
 * @param reportedCost - Provider-billed subtotal and dispatch-level coverage, when observed.
 * @returns Complete attempt cost and any unpriced dimensions.
 */
function agentAttemptCost(
	provider: string | null,
	model: string,
	usage: agent.AgentRunUsage,
	requestUsageEntries: AIRequestCostUsageEntry[],
	hostedToolUsage: Record<string, number>,
	requestedTier: unknown,
	reportedCost: ProviderReportedCostSummary | null,
): AgentAttemptCost {
	if (reportedCost && reportedCost.reportedRequestCount > 0) {
		return {
			modelCostUSD: null,
			hostedToolCostUSD: 0,
			unpricedHostedToolUsage: reportedCost.costUSD === null ? normalizedHostedToolUsage(hostedToolUsage) : {},
			knownCostUSD: reportedCost.knownCostUSD,
			costUSD: reportedCost.costUSD,
			pricingUsage: 'provider_reported',
			reportedCost,
		};
	}
	const usesPerRequestUsage = usage.requests > 0
		&& requestUsageEntries.length === usage.requests;
	const usesSingleRequestAggregate = usage.requests === 1
		&& requestUsageEntries.length === 0;
	const modelCostUSD = provider === AI_PROVIDER.openai
		? usesPerRequestUsage
			? calculateAIRequestEntriesCostUSD(model, requestUsageEntries)
			: usesSingleRequestAggregate
				? calculateAIRequestCostUSD(model, { ...usage, serviceTier: effectiveAIServiceTier(undefined, requestedTier) })
				: null
		: null;
	const hostedToolCost = provider === AI_PROVIDER.openai
		? calculateAIHostedToolCost(hostedToolUsage)
		: {
			costUSD: 0,
			unpricedUsage: normalizedHostedToolUsage(hostedToolUsage),
		};
	const knownCostUSD = combineAIRequestCostUSD(modelCostUSD ?? 0, hostedToolCost.costUSD) ?? 0;
	const costUSD = Object.keys(hostedToolCost.unpricedUsage).length === 0
		? combineAIRequestCostUSD(modelCostUSD, hostedToolCost.costUSD)
		: null;

	return {
		modelCostUSD,
		hostedToolCostUSD: hostedToolCost.costUSD,
		unpricedHostedToolUsage: hostedToolCost.unpricedUsage,
		knownCostUSD,
		costUSD,
		pricingUsage: provider !== AI_PROVIDER.openai
			? 'unpriced_incomplete'
			: usesPerRequestUsage
				? 'per_request'
				: usesSingleRequestAggregate
					? 'single_request_aggregate'
					: 'unpriced_incomplete',
	};
}

/**
 * Normalizes completed hosted-tool counts when provider-specific pricing is absent.
 *
 * @param usage - Hosted-tool counts observed during one provider attempt.
 * @returns Positive whole call counts that must remain explicitly unpriced.
 */
function normalizedHostedToolUsage(usage: Record<string, number>): Record<string, number> {
	const normalized: Record<string, number> = {};

	for (const [toolName, count] of Object.entries(usage)) {
		if (!Number.isFinite(count) || count <= 0) continue;

		normalized[toolName] = Math.trunc(count);
	}

	return normalized;
}

/**
 * Returns a cost result for an attempt with no observed billable usage.
 *
 * @param providerStarted - Whether execution may have crossed the provider boundary.
 * @returns Confirmed zero before provider work, otherwise an unknown cost.
 */
function emptyAgentAttemptCost(providerStarted: boolean): AgentAttemptCost {
	return {
		modelCostUSD: providerStarted ? null : 0,
		hostedToolCostUSD: 0,
		unpricedHostedToolUsage: {},
		knownCostUSD: 0,
		costUSD: providerStarted ? null : 0,
		pricingUsage: providerStarted ? 'unpriced_incomplete' : 'known_zero',
	};
}

/**
 * Builds the persisted response payload for one provider attempt.
 *
 * @param usage - Normalized aggregate usage.
 * @param requestUsageEntries - Per-provider-request usage entries.
 * @param cost - Complete and partial cost result.
 * @param hostedToolUsage - Completed hosted provider-tool counts.
 * @param metadata - Attempt result fields such as response id or error.
 * @returns Auditable attempt response without raw model content.
 */
function agentAttemptResponse(
	usage: agent.AgentRunUsage,
	requestUsageEntries: AIRequestCostUsageEntry[],
	cost: AgentAttemptCost,
	hostedToolUsage: Record<string, number>,
	metadata: Record<string, unknown>,
): Record<string, unknown> {
	return {
		...metadata,
		usage,
		cost: {
			modelCostUSD: cost.modelCostUSD,
			hostedToolCostUSD: cost.hostedToolCostUSD,
			unpricedHostedToolUsage: cost.unpricedHostedToolUsage,
			knownCostUSD: cost.knownCostUSD,
			requestCostUSD: cost.costUSD,
			hostedToolUsage,
			pricingUsage: cost.pricingUsage,
			...(cost.reportedCost ? { reportedCost: cost.reportedCost } : {}),
			requestUsageEntries,
		},
	};
}

/**
 * Returns the absence-preserving usage shape for an attempt without SDK usage.
 *
 * @returns Empty usage with no invented provider token counts.
 */
function emptyAgentRunUsage(): agent.AgentRunUsage {
	return {
		requests: 0,
		inputTokens: null,
		outputTokens: null,
		totalTokens: null,
		reasoningTokens: null,
		cachedTokens: null,
		cacheWriteTokens: null,
	};
}

/**
 * Applies the explicitly selected service tier only to direct OpenAI requests.
 *
 * @param settings - Agent-owned model settings.
 * @param provider - Provider selected for the current attempt.
 * @param serviceTier - Explicit class selection, frozen in queued run payloads.
 * @returns Provider-safe settings with the selected OpenAI tier.
 */
function modelSettingsForProvider(settings: ModelSettings, provider: string, serviceTier: AIServiceTier): ModelSettings {
	assertAIServiceTier(provider, serviceTier);
	if (provider !== AI_PROVIDER.openai) {
		const { contextManagement: _contextManagement, ...providerSettings } = settings;
		return providerSettings;
	}

	return {
		...settings,
		providerData: {
			...(settings.providerData ?? {}),
			service_tier: serviceTier,
		},
	};
}

/**
 * Checks whether a failed agent attempt accumulated any potentially billable work.
 *
 * @param usage - Mutable Agents SDK usage collected during the attempt.
 * @param hostedToolUsage - Completed hosted provider-tool calls for the attempt.
 * @returns True when a failed-attempt child request should preserve usage.
 */
function hasBillableAgentAttemptUsage(
	usage: Usage,
	hostedToolUsage: Record<string, number>,
): boolean {
	return usage.requests > 0
		|| usage.inputTokens > 0
		|| usage.outputTokens > 0
		|| Object.values(hostedToolUsage).some(count => Number.isFinite(count) && count > 0);
}

/**
 * Sums one token detail field across the SDK's aggregate detail records.
 *
 * @param details - Usage detail records.
 * @param key - Detail key to sum.
 * @returns Total when positive, otherwise null.
 */
function sumTokenDetails(details: Array<Record<string, number>>, key: string): number | null {
	const total = details.reduce((sum, detail) => {
		const value = detail[key];

		return typeof value === 'number' && Number.isFinite(value) ? sum + value : sum;
	}, 0);

	return total > 0 ? total : null;
}

/**
 * Reads one token detail from an individual SDK request usage entry.
 *
 * @param details - Provider request token-detail record.
 * @param key - Detail key to read.
 * @returns Non-negative integer detail value, or null when absent.
 */
function tokenDetailValue(details: Record<string, number>, key: string): number | null {
	const value = details[key];

	return typeof value === 'number' && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: null;
}

/**
 * Normalizes finite numbers while preserving unknown usage values as null.
 *
 * @param value - Numeric usage value.
 * @returns Integer usage value or null.
 */
function numberOrNull(value: number): number | null {
	return Number.isFinite(value) ? Math.trunc(value) : null;
}

/**
 * Creates the public agent error payload for stream errors.
 *
 * @param error - Unknown error value.
 * @param fallback - Fallback public error message.
 * @returns Public stream error payload.
 */
function agentErrorPayload(error: unknown, fallback: string): agent.AgentToolErrorPayload {
	if (isOpenAIContextLimitError(error)) {
		const { code, message } = new AIContextLimitError();
		return { code, message };
	}
	return {
		code: inactivityFailureCode(error) ?? (error instanceof AgentConversationReadError && error.statusCode === 409 ? 'conversation_busy' : error instanceof AIAllowanceExceededError ? error.publicCode : error instanceof BillingCreditsExhaustedError ? 'credits_exhausted' : undefined),
		message: error instanceof Error && error.message ? error.message : fallback,
		details: error instanceof AgentAuthorizationError ? undefined : errorDetails(error),
	};
}

/** Preserves the transport's inactivity code through the agent's retry and terminal wrappers. */
function inactivityFailureCode(error: unknown): string | null {
	const code = AIProviderTimeoutError.code;
	if (error instanceof AIProviderTimeoutError) return code;
	if ((error instanceof AIProviderRetryError || error instanceof AIProviderStoppedError) && error.providerCode === code) return code;
	return null;
}

/**
 * Returns safe developer-facing error details without including secrets.
 *
 * @param error - Unknown error value.
 * @returns Safe error details.
 */
function errorDetails(error: unknown): unknown {
	if (error instanceof Error) {
		return {
			name: error.name,
			message: error.message,
			stack: process.env.NODE_ENV === 'production' ? undefined : error.stack,
		};
	}

	return error;
}

/**
 * Safely narrows unknown values to object records.
 *
 * @param value - Unknown value.
 * @returns Object record or null.
 */
function recordValue(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

/** Reads an exact input token count from the wire, where omitted usage remains distinct from zero. */
function contextTokenCount(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Returns a string value when the unknown input is a non-empty string.
 *
 * @param value - Unknown value.
 * @returns String value or null.
 */
function stringValue(value: unknown): string | null {
	return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Builds a stable frontend id for a prompt-context timeline item.
 *
 * @param aiRequestId - Persisted AI request id when available.
 * @param traceId - Provider trace id used as a fallback.
 * @returns Prompt-context timeline id.
 */
function promptContextId(aiRequestId: unknown, traceId: string): string {
	const id = aiRequestId === null || aiRequestId === undefined ? traceId : String(aiRequestId);

	return `prompt_context:${id}`;
}

/**
 * Serializes dates for stream events.
 *
 * @param value - Date value to serialize.
 * @returns ISO timestamp.
 */
function dateString(value: Date | null): string {
	return value instanceof Date ? value.toISOString() : new Date().toISOString();
}

/** Normalizes a trusted app context identity without requiring a particular user or tenant model. */
function contextIdentity(value: { id: unknown } | string | null | undefined): string {
	if (typeof value === 'string') return value;
	return value?.id == null ? '' : String(value.id);
}
