import { Readable } from 'node:stream';
import type { App } from '@db3.ai/app';
import { AIAllowanceExceededError, AIRateLimitDeferredError, AIRequestTrackingError, AIUsagePersistenceError, AI_REQUEST_STATUS, AiRequest, chunkEmbeddingText, type Ai } from '@db3.ai/app/ai';
import { MEDIA_UPLOAD_TYPES } from '@db3.ai/app/media';
import type { FastifyInstance } from 'fastify';
import type { AiAllowance } from '../ai/AiAllowance';
import type { StarterConfig } from '../config';
import { Note } from '../models/Note';
import { indexableNoteVector, indexNoteEmbedding, relatedNotes } from '../models/noteSemanticSearch';
import { HttpError } from './errors';
import { storeNoteAttachment } from './noteAttachments';
import { requireUser } from './session';

const id = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' };
const noteParams = { type: 'object', required: ['id'], properties: { id } };
const savedParams = { type: 'object', required: ['id', 'requestId'], properties: { id, requestId: id } };
const embeddingBody = { type: 'object', additionalProperties: false, properties: { retainResult: { type: 'boolean' } } };
const embeddingOperation = 'embeddings.create';
const indexBody = { type: 'object', additionalProperties: false, required: ['requestId'], properties: { requestId: id } };
const relatedBody = { ...indexBody, properties: { ...indexBody.properties,
	limit: { type: 'integer', minimum: 1, maximum: 20 }, maxDistance: { type: 'number', minimum: 0, maximum: 2 },
} };

interface PassageSelection {
	maxTokens?: number;
	overlapTokens?: number;
	passageIndex?: number;
	retainResult?: boolean;
	requestId?: string;
}

const passageBody = { type: 'object', additionalProperties: false, properties: {
	maxTokens: { type: 'integer' }, overlapTokens: { type: 'integer' }, passageIndex: { type: 'integer', minimum: 0 },
	retainResult: { type: 'boolean' }, requestId: id,
} };

/** Registers owner-scoped generation and exact-source embedding recovery through the installed AI service. */
export function registerNoteGeneration(server: FastifyInstance, app: App, ai: Ai | null, allowance: AiAllowance, config: StarterConfig): void {
	const attachmentLimit = config.notesAttachmentMaxBytes ?? app.config.get<number>('notes.attachmentMaxBytes');
	server.post<{ Params: { id: string }; Body: { retainResult?: boolean } }>('/api/notes/:id/embedding', {
		schema: { params: noteParams, body: embeddingBody },
	}, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const model = config.notesEmbeddingModel;
		if (!ai || !model) throw new HttpError(503, 'Note embeddings are not configured.');
		const result = await generateNoteEmbedding(ai, allowance, user.id!, note.id!, model, source(note), request.body.retainResult);
		return reply.header('Cache-Control', 'private, no-store').send(result);
	});
	server.post<{ Params: { id: string }; Body: { requestId: string } }>('/api/notes/:id/embedding-index', {
		schema: { params: noteParams, body: indexBody },
	}, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const model = config.notesEmbeddingModel;
		if (!model) throw new HttpError(503, 'Note embeddings are not configured.');
		const text = source(note);
		const { vector } = await retainedNoteEmbedding(request.body.requestId, user.id!, note.id!, model, text);
		if (!indexableNoteVector(vector)) throw new HttpError(422, 'Search needs a nonzero 1536-component embedding.');
		await indexNoteEmbedding(user.id!, note.id!, text, model, vector);
		return reply.code(204).header('Cache-Control', 'private, no-store').send();
	});
	server.post<{ Params: { id: string }; Body: { requestId: string; limit?: number; maxDistance?: number } }>('/api/notes/:id/related', {
		schema: { params: noteParams, body: relatedBody },
	}, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const model = config.notesEmbeddingModel;
		if (!model) throw new HttpError(503, 'Note embeddings are not configured.');
		const { requestId, limit = 10, maxDistance } = request.body;
		const { vector } = await retainedNoteEmbedding(requestId, user.id!, note.id!, model, source(note));
		if (!indexableNoteVector(vector)) throw new HttpError(422, 'Search needs a nonzero 1536-component embedding.');
		return reply.header('Cache-Control', 'private, no-store').send({
			notes: await relatedNotes(user.id!, note.id!, model, vector, limit, maxDistance),
		});
	});
	server.get<{ Params: { id: string; requestId: string } }>('/api/notes/:id/embedding/:requestId', { schema: { params: savedParams } }, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const model = config.notesEmbeddingModel;
		if (!ai || !model) throw new HttpError(503, 'Note embeddings are not configured.');
		const result = await retainedNoteEmbedding(request.params.requestId, user.id!, note.id!, model, source(note));
		return reply.header('Cache-Control', 'private, no-store').send(result);
	});
	server.post<{ Params: { id: string }; Body: PassageSelection }>('/api/notes/:id/embedding-passages', {
		schema: { params: noteParams, body: passageBody },
	}, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const { passageIndex, requestId, retainResult, maxTokens, overlapTokens } = request.body;
		if (passageIndex === undefined && (retainResult || requestId) || requestId && retainResult) {
			throw new HttpError(400, 'Invalid passage selection.');
		}
		const passages = prepareNotePassages(note, maxTokens, overlapTokens);
		reply.header('Cache-Control', 'private, no-store');
		if (passageIndex === undefined) return reply.send({ passages });
		const passage = passages[passageIndex];
		if (!passage) throw new HttpError(400, 'Invalid passage selection.');
		const model = config.notesEmbeddingModel;
		if (!ai || !model) throw new HttpError(503, 'Note embeddings are not configured.');
		const embedding = requestId
			? await retainedNoteEmbedding(requestId, user.id!, note.id!, model, passage.input)
			: await generateNoteEmbedding(ai, allowance, user.id!, note.id!, model, passage.input, retainResult);
		return reply.send({ passage, embedding });
	});
	server.post<{ Params: { id: string } }>('/api/notes/:id/illustration', { schema: { params: noteParams } }, async (request, reply) => {
		const user = await requireUser(app, request);
		const note = await ownedNote(user.id!, request.params.id);
		const model = config.notesImageModel;
		if (!ai || !model) throw new HttpError(503, 'Note illustrations are not configured.');
		const release = allowance.acquire(user.id!);
		try {
			const result = await ai.generateImage({ model, prompt: 'Create an illustration for this saved note. Use the note as source material. ' + source(note),
				size: '1024x1024', quality: 'low', outputFormat: 'png' }, {
				user: user.id!, scope: note.id!,
				/** Rechecks ownership before adopting the generated bytes into the usual private attachment library. */
				async store(image) {
					const current = await ownedNote(user.id!, note.id!);
					const bytes = Buffer.from(image.b64Json, 'base64');
					return storeNoteAttachment(app, current, 'note-illustration.png', Readable.from([bytes]),
						attachmentLimit, MEDIA_UPLOAD_TYPES.png, config.notesDisk);
				},
			});
			if (!result.aiRequestId || !result.stored) throw new HttpError(502, 'The AI generation could not complete.');
			return reply.code(201).send({ requestId: result.aiRequestId, model: result.model, attachment: result.stored });
		} catch (error) {
			throw generationError(error);
		} finally {
			release();
		}
	});
}

/** Authorizes the note before any provider dispatch or saved request access. */
async function ownedNote(owner: string, id: string): Promise<Note> {
	const note = await Note.where({ id, owner }).first();
	if (!note) throw new HttpError(404, 'Note not found.');
	return note;
}

/** Builds the exact saved-text input used for both embedding and recovery. */
function source(note: Note): string { return `${note.title}\n\n${note.body}`; }

/** Prepares provider-independent passages from the current saved body and server-owned title. */
function prepareNotePassages(note: Note, maxTokens?: number, overlapTokens?: number) {
	try {
		return chunkEmbeddingText(note.body!, { context: `title: ${note.title}`, maxTokens, overlapTokens });
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : 'Invalid passage settings.');
	}
}

/** Embeds exactly the selected source while applying the app's allowance and actor scope. */
async function generateNoteEmbedding(ai: Ai, allowance: AiAllowance, owner: string, note: string, model: string, input: string, retainResult = false) {
	const release = allowance.acquire(owner);
	try {
		const result = await ai.generateEmbedding(input, model, { user: owner, scope: note, operation: embeddingOperation, retainResult });
		if (!result.aiRequestId || !isEmbedding(result.vector)) throw new HttpError(502, 'The AI generation could not complete.');
		return { requestId: result.aiRequestId, model: result.model, vector: result.vector };
	} catch (error) {
		throw generationError(error);
	} finally {
		release();
	}
}

/** Reads a retained vector only for the identical trusted actor, note, provider input, and model. */
async function retainedNoteEmbedding(id: string, owner: string, note: string, model: string, text: string) {
	const saved = await AiRequest.where({ id, user: owner, scope: note, operation: embeddingOperation,
		model, status: AI_REQUEST_STATUS.completed }).first();
	const input = saved?.request as { input?: unknown; model?: unknown } | null | undefined;
	const output = saved?.response as { data?: { embedding?: unknown }[] } | null | undefined;
	const vector = output?.data?.[0]?.embedding;
	if (!saved || input?.input !== text || input.model !== model || !isEmbedding(vector)) throw new HttpError(404, 'AI result is unavailable.');
	return { requestId: saved.id, model, vector };
}

/** Requires an ordinary nonempty finite vector before sending it to the authenticated caller. */
function isEmbedding(value: unknown): value is number[] {
	return Array.isArray(value) && value.length > 0 && value.length <= 65_536 && value.every(item => typeof item === 'number' && Number.isFinite(item));
}

/** Exposes a stable capacity or application error without returning provider diagnostics to the browser. */
function generationError(error: unknown): Error {
	if (error instanceof AIAllowanceExceededError) return error;
	if (error instanceof AIRateLimitDeferredError) return new HttpError(429, 'AI provider capacity is temporarily reserved.');
	if (error instanceof AIRequestTrackingError || error instanceof AIUsagePersistenceError) return new HttpError(503, 'AI generation tracking is unavailable.');
	if (error instanceof HttpError && error.statusCode === 400) return new HttpError(502, 'The AI generation could not complete.');
	return error instanceof HttpError ? error : new HttpError(502, 'The AI generation could not complete.');
}
