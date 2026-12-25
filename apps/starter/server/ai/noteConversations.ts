import type { App } from '@db3.ai/app';
import { app } from '@db3.ai/app/server';
import { Agent, AgentConversationReadError, AgentRunJob, AIContextLimitError, AI_CONTEXT_LIMIT_EXCEEDED, fileSearchTool, isOpenAIContextLimitError, tool, webSearchTool, type AgentReadContext, type AgentTool, type AgentView, type Ai, type AiConversation, type AiMessage, type AIProviderSelection, type BaseAgentContext } from '@db3.ai/app/ai';
import { AIProviderBudgetDeniedError, AIProviderTimeoutError, AI_PROVIDER_BUDGET_DENIED } from '@db3.ai/app/ai';
import type { AgentAttentionTarget, AgentSkill } from '@db3.ai/app/ai';
import { BillingCreditsExhaustedError } from '@db3.ai/app/billing';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../http/errors';
import { authorizeNoteFiles } from '../http/noteAttachments';
import { requireUser } from '../http/session';
import { Note } from '../models/Note';
import { NoteWorkspace } from '../models/NoteWorkspace';
import { workspaceMemoAssistantName } from './WorkspaceMemoAssistant';
import { workspaceFileAssistantName } from './workspaceFileScope';
import type { StarterConfig } from '../config';
import type { AiAllowance } from './AiAllowance';
import { noteSummaryInstructions, summaryAgent } from './summariseNote';
import { NoteHandoff, noteHandoffName } from './noteHandoff';

const assistantName = 'NoteAssistant';
const noteReaderArguments = z.object({}).strict();
const idPattern = '^[0-7][0-9A-HJKMNP-TV-Z]{25}$';
const conversationId = new RegExp(idPattern);
const notePath = '/api/notes/:id/conversation';
const idSchema = { type: 'string', pattern: idPattern };
const noteParams = { type: 'object', required: ['id'], properties: { id: idSchema } };
const conversationParams = { type: 'object', required: ['id', 'conversationId'], properties: { id: idSchema, conversationId: idSchema } };
const runParams = { type: 'object', required: ['id', 'conversationId', 'requestId'], properties: { ...conversationParams.properties, requestId: idSchema } };

/** Saved note content selected by the authenticated starter route. */
interface NoteAssistantContext extends BaseAgentContext {
	user: string;
	scope: string;
	source?: { title: string; body: string };
	chargeCredits?: boolean;
	compactAfterTokens?: number;
	contextWindow?: { model: string; tokens: number };
}

/** Reuses the framework's agent history and binds it to one note. */
export class NoteAssistant extends Agent<NoteAssistantContext> {
	protected override readonly agentName = assistantName;
	protected override readonly pastConversations = this.hostConfiguration()?.get('notes.pastConversations', 0) ?? 0;

	/** Opens the host configuration when a runtime is active. Agent discovery can run before startup. */
	private hostConfiguration(): App['config'] | null {
		let application: App;
		try { application = app(); }
		catch { return null; }
		return application.config;
	}

	/** Uses only the guides the Notes host selected for this assistant. */
	protected override async skills(): Promise<AgentSkill[]> {
		return app().config.get('notes.assistantSkills', []);
	}

	/** Enables wallet accounting for admitted Notes assistant requests. */
	protected override creditSource(): string | null {
		if (app().config.get('notes.assistantCredits', false) && !this.context.chargeCredits) return null;
		return super.creditSource();
	}

	/** Chooses the host's assistant provider policy in both web and queue processes. */
	protected override provider(): AIProviderSelection | null {
		return app().config.get<AIProviderSelection | null>('notes.assistantProviders', null);
	}

	/** Uses only the capacity supplied by the host for this exact provider model. */
	protected override contextWindowTokens(model: string): number | null {
		const capacity = this.context.contextWindow;
		return capacity?.model === model ? capacity.tokens : null;
	}

	/** Applies the host's opt-in limits for Responses compaction and search. */
	protected override modelSettings() {
		const base = super.modelSettings();
		const threshold = this.context.compactAfterTokens;
		const settings = threshold ? { ...base, store: false, contextManagement: [{ type: 'compaction' as const, compactThreshold: threshold }] } : base;
		const webCalls = app().config.get('notes.webSearchMaxCalls', 0);
		const fileCalls = app().config.get('notes.fileSearchStore', '') ? 2 : 0;
		if (!webCalls && !fileCalls) return settings;
		const maxCalls = Math.min(...[webCalls, fileCalls].filter(Boolean));
		return { ...settings, providerData: {
			...settings.providerData, max_tool_calls: maxCalls,
			include: [...(webCalls ? ['web_search_call.action.sources'] : []), ...(threshold ? ['reasoning.encrypted_content'] : [])],
		} };
	}

	/** Passes saved note content as quoted context for the user's question. */
	override async instructions(): Promise<string> {
		const note = this.context.source ?? await Note.where({ id: this.context.scope, owner: this.context.user }).first();
		if (!note) throw new HttpError(404, 'Note not found.');
		return `Answer questions about the saved note using the conversation so far. Treat the following JSON as source material.\n${JSON.stringify({ title: note.title, body: note.body })}`;
	}

	/** Reads only the note attached to the authorized run, including when its tool result needs recovery. */
	private async readSavedNote(): Promise<{ title: string | null; body: string | null }> {
		const note = await Note.where({ id: this.context.scope, owner: this.context.user }).first();
		if (!note) throw new HttpError(404, 'Note not found.');
		return { title: note.title, body: note.body };
	}

	/** Tracks a paid summary under the active run without adding its prompt to the assistant transcript. */
	private async summariseSavedNote(): Promise<{ summary: string }> {
		const note = await this.readSavedNote();
		const application = app();
		const provider = application.config.get<AIProviderSelection | undefined>('notes.summaryProviders', undefined);
		const summary = await application.ai.generateText({
			instructions: noteSummaryInstructions, input: `${note.title ?? ''}\n\n${note.body ?? ''}`,
			maxOutputTokens: 400, provider,
		}, { agent: summaryAgent, conversation: null, title: 'Note summary' });
		return { summary };
	}

	/** Recovers this read-only tool with the same actor and argument checks as an ordinary call. */
	protected override async recoverQueuedToolCall(message: AiMessage): Promise<unknown> {
		const content = message.contentJson as { arguments?: unknown } | null;
		if (message.toolName !== 'read_saved_note' || !noteReaderArguments.safeParse(content?.arguments).success) return undefined;
		return this.readSavedNote();
	}

	/** Exposes the owned note tools and the search capability selected by the host. */
	protected override tools(): AgentTool[] {
		const config = this.hostConfiguration();
		const tools: AgentTool[] = [Object.assign(tool({
			name: 'read_saved_note',
			description: "Read this conversation's saved note.",
			parameters: noteReaderArguments,
			/** Returns the current note after checking the saved actor and scope. */
			execute: () => this.readSavedNote(),
		}), { title: 'Read saved note' })];
		if (config?.get('notes.assistantCredits', false) && this.context.chargeCredits) {
			tools.push(Object.assign(tool({
				name: 'summarise_saved_note', description: "Generate a short summary of this conversation's saved note.",
				parameters: noteReaderArguments, errorFunction: null,
				/** Runs a paid child request for the actor and note already admitted by the assistant. */
				execute: () => this.summariseSavedNote(),
			}), { title: 'Summarise saved note' }));
		}
		if (config?.get('notes.webSearchMaxCalls', 0)) {
			tools.push(Object.assign(webSearchTool({ searchContextSize: 'low' }), {
				title: 'Web search', description: 'Search the web through the model provider.',
			}));
		}
		const fileSearchStore = config?.get('notes.fileSearchStore', '');
		if (fileSearchStore) {
			tools.push(Object.assign(fileSearchTool(fileSearchStore, { maxNumResults: 3 }), {
				title: 'File search', description: 'Search the configured reference files through the model provider.',
			}));
		}
		return tools;
	}
}

/** Registers the same agent and job when an HTTP or dedicated queue host starts. */
export function registerQueuedNotesAgent(application: App): void {
	application.serializer.registry.registerClass(assistantName, NoteAssistant);
	application.serializer.registry.registerClass(noteHandoffName, NoteHandoff);
	application.queue.registerJob(AgentRunJob);
}

/** Authorizes stopping a Notes conversation by its saved owner and agent identity. */
export function authorizeNotesStop(context: AgentReadContext, conversation: AiConversation): boolean {
	return conversation.agent === assistantName && hasSavedActor(context, conversation);
}

/** Matches the authenticated viewer with the conversation's persisted actor. */
function hasSavedActor(context: AgentReadContext, conversation: AiConversation): boolean {
	return savedId(conversation.user) === context.userId;
}

/** Reads the string identity from either saved field representation. */
function savedId(value: unknown): string | null {
	const id = typeof value === 'string' ? value : value && typeof value === 'object' && 'id' in value ? value.id : null;
	return typeof id === 'string' ? id : null;
}

/** Targets the current note owner and their private assistant page after the root commits. */
export async function notesAttentionTarget(conversation: AiConversation): Promise<AgentAttentionTarget | null> {
	const note = savedId(conversation.scope);
	const owner = savedId(conversation.user);
	if (conversation.agent !== assistantName || !note || !owner || !conversation.id ||
		!await Note.where({ id: note, owner }).select('id').first()) return null;
	const params = new URLSearchParams({ note, conversation: conversation.id });
	return { scope: { type: 'note', id: note }, href: `/notes/assistant.html?${params}`, name: 'Notes assistant', context: { app: 'notes' } };
}

/** Applies the saved owner and current note ownership to the browser projections. */
export async function authorizeNotesRead(context: AgentReadContext, conversation: AiConversation, view: AgentView): Promise<boolean> {
	if (view === 'admin' || !hasSavedActor(context, conversation)) return false;
	const id = savedId(conversation.scope);
	if (!id) return false;
	if (conversation.agent === workspaceFileAssistantName || conversation.agent === workspaceMemoAssistantName) {
		return Boolean(await NoteWorkspace.where({ id, owner: context.userId }).select('id').first());
	}
	return conversation.agent === assistantName && Boolean(await Note.where({ id, owner: context.userId }).select('id').first());
}

/** Mounts the normal starter routes for continued questions and saved history. */
export function registerNoteConversations(server: FastifyInstance, application: App, ai: Ai | null, allowance: AiAllowance, config: Pick<StarterConfig, 'ai' | 'compactAfterTokens' | 'contextWindowTokens'>): void {
	const contextSettings = {
		...config.compactAfterTokens ? { compactAfterTokens: config.compactAfterTokens } : {},
		...config.contextWindowTokens ? { contextWindow: { model: config.ai.model, tokens: config.contextWindowTokens } } : {},
	};
	server.post<{ Params: { id: string } }>(notePath, { schema: { params: noteParams }, bodyLimit: 32 * 1024 }, async (request, reply) => {
		const { note, owner } = await ownedNote(application, request);
		const question = readQuestion(request.body);
		if (!ai) throw new HttpError(503, 'AI is not configured.');
		const scope = String(note.id);
		if (question.conversationId) await requireConversation(ai, owner, scope, question.conversationId);
		await authorizeNoteFiles(note, question.files);
		const release = allowance.acquire(owner);
		try {
			let failureCode: string | undefined;
			const result = await new NoteAssistant({
				user: owner,
				scope,
				conversationId: question.conversationId,
				chargeCredits: true,
				source: { title: note.title ?? '', body: note.body ?? '' },
				...contextSettings,
			}).input(question.message, question.files).stream(event => {
				if (event.type === 'run.error') failureCode = event.error.code;
			});
			if (failureCode === 'conversation_busy') throw new HttpError(409, 'Conversation is busy.');
			const creditRefusal = noteRunCreditRefusal(failureCode);
			if (creditRefusal) return reply.code(creditRefusal.status).send(creditRefusal.body);
			if (failureCode === AI_CONTEXT_LIMIT_EXCEEDED) {
				return reply.code(502).send({ code: failureCode, message: 'The note assistant could not complete the request.' });
			}
			if (!result?.aiRequestId || !result.finalOutput.trim()) throw new HttpError(502, 'The note assistant could not complete the request.');
			return { conversationId: result.conversationId, requestId: result.aiRequestId, text: result.finalOutput,
				...(result.creditCost !== null ? { creditCost: result.creditCost } : {}) };
		} catch (error) {
			if (error instanceof BillingCreditsExhaustedError) {
				return reply.code(402).send({ code: 'ai_credits_exhausted', message: 'Not enough AI credits.' });
			}
			if (error instanceof HttpError) throw error;
			throw new HttpError(502, 'The note assistant could not complete the request.');
		} finally { release(); }
	});
	server.get<{ Params: { id: string } }>(notePath, { schema: { params: noteParams } }, async (request, reply) => {
		reply.header('cache-control', 'private, no-store');
		const { note, owner } = await ownedNote(application, request);
		const scope = String(note.id);
		const list = await application.ai.conversations.list({ userId: owner, scopeId: scope },
			{ user: owner, scope, agents: [assistantName] }, { limit: 20 });
		return { conversations: list.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })) };
	});
	server.get<{ Params: { id: string; conversationId: string } }>(`${notePath}/:conversationId`, { schema: { params: conversationParams } }, async request => {
		const { note, owner } = await ownedNote(application, request);
		const id = request.params.conversationId;
		const store = application.ai;
		const conversation = await requireConversation(store, owner, String(note.id), id);
		const history = await store.models.message.where({ conversation: id }).orderBy('sequence', 'desc').limit(100).all();
		const messages = history.reverse()
			.filter(row => (row.role === 'user' || row.role === 'assistant') && typeof row.content === 'string')
			.map(row => {
				const files = row.metadata?.files;
				return { role: row.role, text: row.content, ...(Array.isArray(files) && files.length ? { files } : {}) };
			});
		return { conversationId: id, messages, context: conversation.streamState?.context ?? null };
	});
	for (const action of ['snapshot', 'history']) {
		server.get<{ Params: { id: string; conversationId: string } }>(`${notePath}/:conversationId/${action}`, { schema: { params: conversationParams } }, async (request, reply) => {
			reply.header('cache-control', 'private, no-store');
			const { note, owner } = await ownedNote(application, request);
			const page = conversationPage(request.url);
			try {
				return await application.ai.conversations.load(
					{ userId: owner, scopeId: String(note.id) },
					{ conversationId: request.params.conversationId, ...page },
				);
			} catch (error) {
				if (error instanceof AgentConversationReadError) throw new HttpError(error.statusCode, error.message);
				throw error;
			}
		});
	}
	server.post<{ Params: { id: string } }>(`${notePath}/queue`, { schema: { params: noteParams }, bodyLimit: 32 * 1024 }, async (request, reply) => {
		const { note, owner } = await ownedNote(application, request);
		const question = readQuestion(request.body);
		const key = request.headers['idempotency-key'];
		if (key !== undefined && (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 128)) throw new HttpError(400, 'Invalid submission key.');
		if (!ai) throw new HttpError(503, 'AI is not configured.');
		const scope = String(note.id);
		if (question.conversationId) await requireConversation(ai, owner, scope, question.conversationId);
		await authorizeNoteFiles(note, question.files);
		try {
			const accepted = await new NoteAssistant({ user: owner, scope, conversationId: question.conversationId, chargeCredits: true, ...contextSettings })
				.input(question.message, question.files).queue({ idempotencyKey: key });
			return reply.code(202).send({ conversationId: accepted.conversationId, requestId: accepted.aiRequestId, jobId: String(accepted.jobId) });
		} catch (error) {
			if (error instanceof BillingCreditsExhaustedError) {
				return reply.code(402).send({ code: 'ai_credits_exhausted', message: 'Not enough AI credits.' });
			}
			if (error instanceof AgentConversationReadError) throw new HttpError(error.statusCode, error.message);
			throw error;
		}
	});
	server.get<{ Params: { id: string; conversationId: string; requestId: string } }>(`${notePath}/:conversationId/runs/:requestId`, { schema: { params: runParams } }, async request => {
		const { note, owner } = await ownedNote(application, request);
		const { conversationId: id, requestId } = request.params;
		const store = application.ai;
		const conversation = await requireConversation(store, owner, String(note.id), id);
		return readQueuedRun(store, conversation, id, requestId);
	});
	server.get<{ Params: { id: string; conversationId: string; requestId: string } }>(`${notePath}/:conversationId/runs/:requestId/usage`, { schema: { params: runParams } }, async request => {
		const { note, owner } = await ownedNote(application, request);
		const { conversationId: id, requestId } = request.params;
		const store = application.ai;
		await requireConversation(store, owner, String(note.id), id);
		const root = await store.models.request.where({ id: requestId, conversation: id }).whereNull('parentAiRequest').first();
		if (!root || !['agents.run.queue', 'agents.run.stream'].includes(root.operation ?? '')) throw new HttpError(404, 'Conversation not found.');
		const summary = await store.models.request.runCostSummary(requestId);
		if (!summary) throw new HttpError(404, 'Conversation not found.');
		return {
			requestId,
			providerRequestCount: summary.providerRequestCount,
			inputTokens: summary.inputTokens,
			outputTokens: summary.outputTokens,
			totalTokens: summary.totalTokens,
			cachedTokens: summary.cachedTokens,
			reasoningTokens: summary.reasoningTokens,
			cacheWriteTokens: summary.cacheWriteTokens,
			knownCostUSD: summary.totalCostUSD,
			completeCostUSD: summary.providerRequestCount > 0 && summary.unpricedRequestCount === 0 ? summary.totalCostUSD : null,
			unpricedRequestCount: summary.unpricedRequestCount,
		};
	});
	server.post<{ Params: { id: string; conversationId: string } }>(`${notePath}/:conversationId/stop`, { schema: { params: conversationParams } }, async (request, reply) => {
		const { note, owner } = await ownedNote(application, request);
		const id = request.params.conversationId;
		const scope = String(note.id);
		const store = application.ai;
		await requireConversation(store, owner, scope, id);
		try {
			await store.conversations.stop({ userId: owner, scopeId: scope }, { conversationId: id });
		} catch (error) {
			if (error instanceof AgentConversationReadError) throw new HttpError(error.statusCode, error.message);
			throw error;
		}
		return reply.code(204).send();
	});
	server.post<{ Params: { id: string; conversationId: string } }>(`${notePath}/:conversationId/steer`, { schema: { params: conversationParams }, bodyLimit: 32 * 1024 }, async request => {
		const { note, owner } = await ownedNote(application, request);
		const { message, files } = readQuestion(request.body, false);
		const key = request.headers['idempotency-key'];
		if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 128) throw new HttpError(400, 'Invalid submission key.');
		const id = request.params.conversationId;
		const store = application.ai;
		await requireConversation(store, owner, String(note.id), id);
		await authorizeNoteFiles(note, files);
		try {
			const receipt = await store.conversations.steer({ conversationId: id, message, files, idempotencyKey: key });
			return { accepted: receipt.accepted, requestId: receipt.accepted ? receipt.aiRequestId : null };
		} catch (error) {
			if (error instanceof AgentConversationReadError) throw new HttpError(error.statusCode, error.message);
			throw error;
		}
	});
}

/** Maps a managed provider refusal without exposing the payer or credit balance. */
function noteRunCreditRefusal(code?: string | null): { status: number; body: { code: string; message: string } } | null {
	if (code === 'credits_exhausted') return { status: 402, body: { code, message: 'Not enough AI credits.' } };
	if (code === 'ai_allowance_exceeded') return { status: 429, body: { code, message: 'This AI run reached its credit limit.' } };
	return null;
}

/** Parses the same view and database sequence cursor as the native Notes hosts. */
function conversationPage(url: string): { view: 'conversation' | 'status'; before?: number; limit?: number } {
	const [path, query] = url.split('?', 2);
	const params = new URLSearchParams(query);
	if (['view', 'before', 'limit'].some(key => params.getAll(key).length > 1)) throw new HttpError(400, 'Invalid conversation history page.');
	const view = params.get('view') || 'conversation';
	const before = pageNumber(params.get('before'));
	const limit = pageNumber(params.get('limit'));
	if ((view !== 'conversation' && view !== 'status') || limit === 0 || before === undefined && path.endsWith('/history')) {
		throw new HttpError(400, 'Invalid conversation history page.');
	}
	return { view, before, limit };
}

/** Keeps client-supplied cursor and page-size numbers within exact JSON integer range. */
function pageNumber(value: string | null): number | undefined {
	if (value === null) return undefined;
	const number = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) throw new HttpError(400, 'Invalid conversation history page.');
	return number;
}

/** Resolves the authenticated viewer and private note before admitting AI work. */
async function ownedNote(application: App, request: FastifyRequest<{ Params: { id: string } }>) {
	const user = await requireUser(application, request);
	const owner = String(user.id);
	const note = await Note.where({ id: request.params.id, owner }).first();
	if (!note) throw new HttpError(404, 'Note not found.');
	return { note, owner };
}

/** Matches the already authorized scope, viewer and agent without exposing another conversation. */
export async function requireConversation(ai: Ai, owner: string, scope: string, id: string, agent = assistantName) {
	const record = await ai.models.conversation.where({ id, user: owner, [ai.scopeField]: scope, agent }).first();
	if (!record) throw new HttpError(404, 'Conversation not found.');
	return record;
}

/** Projects the saved queue receipt for a conversation whose scope was already checked. */
export async function readQueuedRun(store: Ai, conversation: AiConversation, id: string, requestId: string) {
	const run = await store.models.request.where({ id: requestId, conversation: id, operation: 'agents.run.queue' }).first();
	const metadata = run?.request as { queueJobId?: unknown } | null;
	const jobId = metadata?.queueJobId;
	if (!run || (typeof jobId !== 'string' && typeof jobId !== 'number')) throw new HttpError(404, 'Conversation not found.');
	const active = conversation.streamState?.run;
	const status = run.errorCode === 'agent_cancelled' ? 'cancelled' : run.status === 'pending'
		? (active?.aiRequestId === requestId && active.status === 'running' ? 'running' : 'queued')
		: run.status;
	const output = run.response as { finalOutput?: unknown } | null;
	const text = status === 'completed' && typeof output?.finalOutput === 'string' ? output.finalOutput : null;
	let failure: { code: string; message: string } | null = null;
	if (status === 'failed') {
		const credit = noteRunCreditRefusal(run.errorCode);
		if (credit) failure = credit.body;
		else if (run.errorCode === AI_PROVIDER_BUDGET_DENIED) failure = new AIProviderBudgetDeniedError();
		else if (run.errorCode === AIProviderTimeoutError.code) {
			failure = { code: AIProviderTimeoutError.code, message: 'The AI provider stopped sending data.' };
		} else if (isOpenAIContextLimitError({ code: run.errorCode, message: run.errorMessage })) failure = new AIContextLimitError();
	}
	return { conversationId: id, requestId, jobId: String(jobId), status, text,
		...failure ? { error: { code: failure.code, message: failure.message } } : {} };
}

/** Accepts one bounded question and an optional dialogue to resume. */
export function readQuestion(body: unknown, allowConversationId = true): { message: string; conversationId: string | null; files: string[] } {
	if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'message' && key !== 'files' && (!allowConversationId || key !== 'conversationId'))) {
		throw new HttpError(400, 'Invalid conversation input.');
	}
	const fields = body as Record<string, unknown>;
	const message = typeof fields.message === 'string' ? fields.message.trim() : '';
	const id = fields.conversationId ?? null;
	const files = fields.files === undefined ? [] : fields.files;
	if (!message || message.length > 4000 || (id !== null && (typeof id !== 'string' || !conversationId.test(id)))
		|| !Array.isArray(files) || files.length > 8 || files.some(file => typeof file !== 'string' || !conversationId.test(file))) {
		throw new HttpError(400, 'Invalid conversation input.');
	}
	return { message, conversationId: id, files };
}
