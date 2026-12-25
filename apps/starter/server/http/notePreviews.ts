import type { App } from '@db3.ai/app';
import { Queue, QueueTerminalError, RedisQueueDriver } from '@db3.ai/app/queue';
import { SerializationError } from '@db3.ai/app/serialization';
import type { FastifyInstance } from 'fastify';
import type { StarterConfig } from '../config';
import { Note } from '../models/Note';
import { HttpError } from './errors';
import { requireUser } from './session';
import { NotePreviewRequest, noteId, notePreviewModel, notePreviewType } from './NotePreviewRequest';

/** Queue selected by both Notes HTTP and dedicated worker roles. */
export const notesPreviewQueue = 'notes-previews';
const jobName = 'notes.preview';
const recentFailures = 50;
const collection = '/api/notes/:id/previews';
const deliveryId = /^[1-9][0-9]{0,18}$/;

interface PreviewRequest {
	ownerId: string;
	noteId: string;
	request?: unknown;
}

/** Composes one preview queue for the web host or the standalone worker. */
export function createNotePreviews(application: App, config: NonNullable<StarterConfig['notesQueue']>) {
	const driver = new RedisQueueDriver({ url: config.url, keyPrefix: config.prefix, connectionTimeoutMs: 2_000 });
	const queue = new Queue(application.db, { driver, queue: notesPreviewQueue, queueMonitor: false });
	registerNotePreviewHandler(application, queue, driver);
	return { driver, queue };
}

/** Installs the same owned-note renderer and committed receipt callback on a preview-capable queue. */
export function registerNotePreviewHandler(application: App, queue: Queue, driver: RedisQueueDriver): void {
	application.serializer.registry.registerClass(notePreviewType, NotePreviewRequest);
	application.serializer.registry.registerModel(notePreviewModel, Note);
	queue.registerHandler<PreviewRequest>(jobName, async job => {
		const input = requestScope(job.payload.data);
		if (!input) throw new QueueTerminalError('Invalid preview request.');
		const note = await restorePreviewNote(application, job.payload.data, input);
		if (typeof note.title !== 'string' || typeof note.body !== 'string') throw new QueueTerminalError('Note content is invalid.');
		driver.retainResult(job, {
			title: note.title,
			excerpt: Array.from(note.body).slice(0, 160).join(''),
			bodyBytes: Buffer.byteLength(note.body),
		}, 600_000, async () => {
			try {
				await application.webSockets.channel(`note:${input.noteId}`).publish('preview.ready', { previewId: String(job.id) });
			} catch {
				application.log.logger.warn('Could not publish committed Notes preview result');
			}
		});
	});
}

/** Mounts the optional Notes Redis queue, handlers, and owner-scoped status routes. */
export function registerNotePreviews(server: FastifyInstance, application: App, config: NonNullable<StarterConfig['notesQueue']>): void {
	const { driver, queue } = createNotePreviews(application, config);
	let worker: ReturnType<Queue['startWorker']> = null;
	server.addHook('onReady', async () => {
		if (config.workers > 0) worker = queue.startWorker({ queues: [notesPreviewQueue], concurrency: config.workers });
	});
	server.addHook('preClose', async () => { await worker?.stopAndDrain(); });
	server.addHook('onClose', async () => { await driver.close(); });
	server.post<{ Params: { id: string } }>(collection, async (request, reply) => {
		const user = await requireUser(application, request);
		const input = { ownerId: user.id!, noteId: request.params.id };
		const note = await requireOwnedNote(input);
		try {
			const request = application.serializer.serialize(new NotePreviewRequest({ ownerId: input.ownerId, note }));
			const id = await queue.dispatch(jobName, { ...input, request });
			return reply.code(202).send({ id: String(id), status: 'queued' });
		} catch {
			throw new HttpError(503, 'Preview service unavailable.');
		}
	});
	server.get<{ Params: { id: string; preview: string } }>(`${collection}/:preview`, async request => {
		const user = await requireUser(application, request);
		const input = { ownerId: user.id!, noteId: request.params.id };
		const id = request.params.preview;
		if (!deliveryId.test(id)) throw new HttpError(400, 'Invalid preview ID.');
		await requireOwnedNote(input);
		const status = await previewStatus(driver, id, input);
		if (!status) throw new HttpError(404, 'Preview not found.');
		return { id, ...status };
	});
}

/** Looks up the note in the active user's scope before a job or receipt can be used. */
async function requireOwnedNote(input: PreviewRequest): Promise<Note> {
	if (!noteId.test(input.noteId)) throw new HttpError(400, 'Invalid note ID.');
	const note = await Note.where({ id: input.noteId, owner: input.ownerId }).first();
	if (!note) throw new HttpError(404, 'Note not found.');
	return note;
}

/** Restores current data and rechecks the original owner before rendering any preview. */
async function restorePreviewNote(application: App, payload: PreviewRequest, input: PreviewRequest): Promise<Note> {
	if (!Object.hasOwn(payload, 'request')) {
		const note = await Note.where({ id: input.noteId, owner: input.ownerId }).first();
		if (!note) throw new QueueTerminalError('Note not found.');
		return note;
	}
	const wire = payload.request;
	if (!wire || typeof wire !== 'object' || !('name' in wire) || wire.name !== notePreviewType) {
		throw new QueueTerminalError('Invalid preview request.');
	}
	let restored: NotePreviewRequest;
	try {
		restored = await application.serializer.deserialize<NotePreviewRequest>(wire);
	} catch (error) {
		if (error instanceof SerializationError) {
			if (error.code === 'active_record_not_found') throw new QueueTerminalError('Note not found.');
			if (error.code === 'active_record_restore_failed') throw error;
		}
		throw new QueueTerminalError('Invalid preview request.');
	}
	const { ownerId, note } = restored.toJSON();
	if (ownerId !== input.ownerId || note.id !== input.noteId) throw new QueueTerminalError('Invalid preview request.');
	if (note.owner !== input.ownerId) throw new QueueTerminalError('Note not found.');
	return note;
}

/** Projects pending, successful and failed jobs without exposing their diagnostics. */
async function previewStatus(driver: RedisQueueDriver, id: string, input: PreviewRequest) {
	try {
		const snapshot = await driver.inspect(id);
		if (snapshot) {
			if (!ownsPreview(snapshot.payload, input)) return null;
			return snapshot.status === 'succeeded'
				? { status: snapshot.status, preview: snapshot.result }
				: { status: snapshot.status };
		}
		const failure = (await driver.failedJobs(recentFailures)).find(job => String(job.id) === id);
		return failure && ownsPreview(failure.payload, input) ? { status: 'failed' } : null;
	} catch {
		throw new HttpError(503, 'Preview service unavailable.');
	}
}

/** Checks the app-owned job name and both parts of its authorization scope. */
function ownsPreview(payload: { job: string; data: unknown }, wanted: PreviewRequest): boolean {
	const scope = requestScope(payload.data);
	return payload.job === jobName && scope?.noteId === wanted.noteId && scope.ownerId === wanted.ownerId;
}

/** Validates resource references recovered from a durable queue envelope. */
function requestScope(data: unknown): PreviewRequest | null {
	if (typeof data !== 'object' || data === null || !('noteId' in data) || !('ownerId' in data)) return null;
	return typeof data.noteId === 'string' && noteId.test(data.noteId) && typeof data.ownerId === 'string' && noteId.test(data.ownerId)
		? { noteId: data.noteId, ownerId: data.ownerId }
		: null;
}
