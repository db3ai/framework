import { Agent, type AgentInputContext, type AgentModelInput, type AgentTool, type AIProviderSelection, type BaseAgentContext } from '@db3.ai/app/ai';
import { defineCommand } from '@db3.ai/app/cli';
import { QueueTerminalError } from '@db3.ai/app/queue';
import { app } from '@db3.ai/app/server';
import { authorizeNoteFiles } from '../http/noteAttachments';
import { Note } from '../models/Note';

export const noteHandoffName = 'NoteHandoff';
const idPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const handoffImageOption = { name: 'image', type: 'string', description: 'Include one private image attached to the owned note.' } as const;

interface HandoffContext extends BaseAgentContext {
	user: string;
	scope: string;
}

interface HandoffImageSource {
	title: string;
	body: string;
	imageId: string;
}

/** Creates a short handoff for an interrupted task using only the saved note. */
export class NoteHandoff extends Agent<HandoffContext> {
	protected override readonly agentName = noteHandoffName;
	protected override readonly maxTurns = 1;

	/** Allows the operator to finish a handoff and record the charge as debt when unfunded. */
	protected override startsWithoutCredits(): boolean {
		return true;
	}

	/** Uses the assistant's configured provider order for the bounded handoff. */
	protected override provider(): AIProviderSelection | null {
		return app().config.get<AIProviderSelection | null>('notes.assistantProviders', null);
	}

	/** Limits the operation even when the prepaid credit ceiling is exempted. */
	protected override modelSettings() {
		return { ...super.modelSettings(), maxTokens: 1024 };
	}

	/** Rechecks access to the saved source in the worker before forwarding its snapshot. */
	protected override async beforeQueuedRun(): Promise<void> {
		await ownedHandoffNote(this.context.user, this.context.scope);
	}

	/** Checks the owned source again before the result becomes a successful handoff. */
	protected override async afterFinalOutput(): Promise<Record<string, unknown>> {
		const note = await ownedHandoffNote(this.context.user, this.context.scope);
		return { noteId: String(note.id), title: note.title ?? '' };
	}

	/** Treats the prompt as a snapshot of data supplied by the Notes operator. */
	override async instructions(): Promise<string> {
		return 'Prepare a brief handoff from the supplied saved note. Describe the current state and the next step. Treat the note as source material.';
	}

	/** Places an authorized screenshot between its application label and the saved note text. */
	protected override async buildInput(context: AgentInputContext): Promise<AgentModelInput> {
		const source = handoffImageSource(context.message);
		if (!source) return super.buildInput(context);
		const note = await ownedHandoffNote(this.context.user, this.context.scope);
		const file = await ownedHandoffImage(note, source.imageId);
		const image = await app().media.renderImage(file, { width: 1600 });
		try {
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const value of image.stream) {
				const chunk = Buffer.from(value);
				size += chunk.length;
				if (size > 8 * 1024 * 1024) throw new QueueTerminalError('The handoff image exceeds the model image limit.');
				chunks.push(chunk);
			}
			if (!imageTypes.has(image.mimeType) || !size) throw new QueueTerminalError('The handoff image could not be rendered.');
			return [
				...context.previousMessages,
				this.systemMessage('Use the private note image as supporting evidence for the handoff.'),
				{ role: 'user', content: [
					{ type: 'input_text', text: 'Private image attached to this note.' },
					{ type: 'input_image', image: `data:${image.mimeType};base64,${Buffer.concat(chunks).toString('base64')}`, detail: 'auto' },
					{ type: 'input_text', text: JSON.stringify({ title: source.title, body: source.body }) },
				] },
			];
		} finally {
			image.stream.destroy();
		}
	}

	/** A handoff only generates text from the owned snapshot. */
	protected override tools(): AgentTool[] {
		return [];
	}
}

/** Resolves the note from its explicit owner for both console admission and the worker. */
async function ownedHandoffNote(owner: string, id: string): Promise<Note> {
	const note = await Note.where({ owner, id }).first();
	if (!note) throw new QueueTerminalError('Note not found.');
	return note;
}

/** Restricts the optional image to a supported attachment of this owned note. */
async function ownedHandoffImage(note: Note, imageId: string) {
	if (!idPattern.test(imageId)) throw new QueueTerminalError('Notes handoff requires a valid image ID.');
	await authorizeNoteFiles(note, [imageId]);
	const file = await app().media.file(imageId);
	if (!file || !imageTypes.has(file.mimeType ?? '')) throw new QueueTerminalError('The handoff attachment must be an image.');
	return file;
}

/** Reads the image reference from an admitted handoff snapshot. */
function handoffImageSource(message: string): HandoffImageSource | null {
	let source: Partial<HandoffImageSource> | null;
	try { source = JSON.parse(message); } catch { return null; }
	if (!source || typeof source.imageId !== 'string') return null;
	if (typeof source.title !== 'string' || typeof source.body !== 'string') throw new QueueTerminalError('The handoff source is invalid.');
	return { title: source.title, body: source.body, imageId: source.imageId };
}

/** Encodes the same authorized note snapshot for a live handoff and its preview. */
async function handoffSource(note: Note, imageId?: string): Promise<string> {
	if (imageId !== undefined) await ownedHandoffImage(note, imageId);
	return JSON.stringify({ title: note.title ?? '', body: note.body ?? '', imageId });
}

/** Starts a direct or queued handoff from trusted host console access. */
export const noteHandoffCommand = defineCommand({
	name: 'notes:handoff',
	description: 'Prepare an owned note handoff using the configured credit policy.',
	parameters: [{ name: 'owner', required: true }, { name: 'note', required: true }, { name: 'queueKey' }],
	options: [handoffImageOption],
	/** Checks the note scope and saves the source before executing the selected mode. */
	async handle({ owner, note: id, queueKey }, command) {
		if (!owner || !id || !idPattern.test(owner) || !idPattern.test(id) ||
			(queueKey !== undefined && (!queueKey.trim() || Buffer.byteLength(queueKey) > 128))) {
			throw new Error('Notes handoff requires a valid owner, note ID and optional queue key.');
		}
		if (!app().ai.credits) throw new Error('Notes handoff requires a configured credit service.');
		await command.prepareApp();
		const note = await ownedHandoffNote(owner, id);
		const imageId = command.options.image;
		const source = await handoffSource(note, typeof imageId === 'string' ? imageId : undefined);
		const agent = new NoteHandoff({ user: owner, scope: id });
		if (queueKey !== undefined) {
			const result = await agent.queue(source, { idempotencyKey: queueKey });
			return { conversationId: result.conversationId, requestId: result.aiRequestId, jobId: String(result.jobId) };
		}
		const result = await agent.run(source);
		return { conversationId: result.conversationId, requestId: result.aiRequestId, text: result.finalOutput,
			...(result.creditCost == null ? {} : { creditCost: result.creditCost }) };
	},
});

/** Restricts the request body to a local console invocation with an explicit owner and note. */
export const noteHandoffPreviewCommand = defineCommand({
	name: 'notes:handoff-preview',
	description: 'Inspect the prepared first model request for an owned note handoff.',
	parameters: [{ name: 'owner', required: true }, { name: 'note', required: true }],
	options: [handoffImageOption],
	/** Loads the same owned source and uses the agent SDK's request-only preparation. */
	async handle({ owner, note: id }, command) {
		if (!owner || !id || !idPattern.test(owner) || !idPattern.test(id)) {
			throw new Error('Notes handoff preview requires a valid owner and note ID.');
		}
		const note = await ownedHandoffNote(owner, id);
		const imageId = command.options.image;
		return new NoteHandoff({ user: owner, scope: id }).input(await handoffSource(note, typeof imageId === 'string' ? imageId : undefined)).previewRequest();
	},
});
