import { Readable } from 'node:stream';
import { posix } from 'node:path';
import { tool } from '@openai/agents';
import { z } from 'zod';
import { MediaFile, MediaItem, MEDIA_ITEM_TYPE, type MediaLibrary } from '../media';
import { viewLink } from '../views/viewLinks';
import { app } from '../server/appContext';
import type { AgentViewKind } from './contracts/AgentViewKind';
import { aiExecutionContext } from './AiExecutionContext';

/** File kinds an agent writes, by extension. Each is text, so the agent can read it back. */
export const AGENT_WRITABLE_FILE_TYPES: Readonly<Record<string, string>> = {
	md: 'text/markdown',
	html: 'text/html',
	svg: 'image/svg+xml',
	mmd: 'text/vnd.mermaid',
	csv: 'text/csv',
	json: 'application/json',
	txt: 'text/plain',
};

/** Largest file an agent writes in one call, in characters. */
const MAX_WRITE_CHARACTERS = 1_000_000;

/** Most characters one read returns. */
const MAX_READ_CHARACTERS = 200_000;

/** Files listed in the instructions; others are found with file_list. */
const INSTRUCTION_FILES = 40;

/** Options for {@link fileViewKind}. */
export interface FileViewKindOptions {
	/** The media library the agent's files live in; it decides who sees them. */
	library(): Promise<MediaLibrary>;
	/** Sees a file the agent wrote or deleted, such as to tell open pages. */
	changed?(item: { id: string; path: string; deleted: boolean }): Promise<void>;
}

/** One file as the agent sees it. */
interface ListedFile {
	path: string;
	link: string;
	type: string;
	updatedAt: string | null;
}

/** A clean slash-prefixed path in the library, or null when it leaves the library or has no known kind. */
function cleanPath(value: string): { path: string; folder: string; name: string; mimeType: string } | null {
	const raw = value.trim().replace(/\\/g, '/');
	if (raw.split('/').includes('..')) return null;
	const path = posix.normalize(`/${raw}`);
	if (path.endsWith('/') || /[\x00-\x1f]/.test(path) || path.length > 300) return null;
	const mimeType = AGENT_WRITABLE_FILE_TYPES[posix.extname(path).slice(1).toLowerCase()];
	return mimeType ? { path, folder: posix.dirname(path), name: posix.basename(path), mimeType } : null;
}

/** The file item at a path or with an id, in this library only. */
async function findItem(library: MediaLibrary, pathOrId: string): Promise<MediaItem | null> {
	const byId = /^[0-9A-Z]{26}$/.test(pathOrId) ? await MediaItem.where({ library, id: pathOrId, type: MEDIA_ITEM_TYPE.file }).first() : null;
	return byId ?? await MediaItem.where({ library, path: posix.normalize(`/${pathOrId.trim()}`), type: MEDIA_ITEM_TYPE.file }).first();
}

/** The library's files, most recently changed first. */
async function listFiles(library: MediaLibrary, limit: number): Promise<ListedFile[]> {
	const items = await MediaItem.where({ library, type: MEDIA_ITEM_TYPE.file }).orderBy('updatedAt', 'desc').limit(limit).all();
	const files = new Map((await MediaFile.where({ library }).whereIn('id', items.map(item => item.file!.stringIdOrFail())).all()).map(file => [file.id, file]));
	return items.map(item => {
		const updated = item.get('updatedAt') as Date | string | null;
		return { path: item.path!, link: viewLink({ kind: 'file', id: item.id! }), type: files.get(item.file!.stringIdOrFail())?.mimeType ?? 'application/octet-stream', updatedAt: updated ? new Date(updated).toISOString() : null };
	});
}

/** Reads a stored file as text, stopping after the read limit. */
async function readText(file: MediaFile): Promise<{ text: string; truncated: boolean }> {
	// One decoder for the whole stream, so a character split across chunks stays whole.
	const decoder = new TextDecoder();
	let text = '';
	for await (const chunk of await app().media.readFileStream(file)) {
		text += decoder.decode(chunk as Uint8Array, { stream: true });
		if (text.length > MAX_READ_CHARACTERS) return { text: text.slice(0, MAX_READ_CHARACTERS), truncated: true };
	}
	return { text: text + decoder.decode(), truncated: false };
}

/**
 * The `file` view kind: files an agent writes and people open from its links, such as a
 * Markdown plan, an HTML prototype, an SVG or Mermaid diagram or a CSV table. Files live in a
 * media library, so files people attached are listed too. Writing a path that exists stores a
 * new version; links show the latest unless they pin one.
 *
 * Gives `file_write`, `file_read`, `file_list` and `file_delete`.
 *
 * @example
 * protected override views() {
 * 	return [fileViewKind({ library: () => app().media.libraryFor({ scopeType: 'project', scopeId: this.projectId }) })];
 * }
 */
export function fileViewKind(options: FileViewKindOptions): AgentViewKind {
	const changed = options.changed ?? (async () => {});
	return {
		kind: 'file',
		async instructions() {
			const files = await listFiles(await options.library(), INSTRUCTION_FILES + 1);
			const lines = files.slice(0, INSTRUCTION_FILES).map(file => `- ${file.path} (${file.type}): ${file.link}`);
			return `Files for this work, kept apart from any code repository. Write a file with file_write when a person should see or keep something bigger than a chat message: a plan or notes in Markdown (.md), a clickable prototype as one self-contained HTML page (.html, styles and scripts inline or from a CDN, no requests to other servers), a diagram as Mermaid (.mmd) or SVG (.svg), or a table as CSV (.csv). Writing an existing path saves a new version, so change a file instead of making a copy. Then link it.
${lines.length ? lines.join('\n') : '- No files yet.'}${files.length > INSTRUCTION_FILES ? '\n- Older files: file_list.' : ''}`;
		},
		tools: () => [
			Object.assign(tool({
				name: 'file_write',
				description: `Creates a file, or saves a new version of the file at that path, and returns its link. Paths end in ${Object.keys(AGENT_WRITABLE_FILE_TYPES).map(extension => `.${extension}`).join(', ')}.`,
				parameters: z.object({
					path: z.string().max(300).describe('Path such as "plan.md" or "prototypes/booking.html".'),
					content: z.string().max(MAX_WRITE_CHARACTERS).describe('The whole file.'),
				}),
				execute: async ({ path, content }) => {
					const target = cleanPath(path);
					if (!target) return { error: `Use a path inside the files, ending in ${Object.keys(AGENT_WRITABLE_FILE_TYPES).map(extension => `.${extension}`).join(', ')}.` };
					const library = await options.library();
					const existing = await findItem(library, target.path);
					const stream = Readable.from([content]);
					const stored = existing
						? await app().media.storeVersion({ item: existing, stream, mimeType: target.mimeType, source: 'agent', meta: writtenBy() })
						: await app().media.storeVisibleFileStream({ library, stream, name: target.name, mimeType: target.mimeType, folderPath: target.folder, source: 'agent', meta: writtenBy() });
					await changed({ id: stored.item.id!, path: stored.item.path!, deleted: false });
					return { path: stored.item.path, link: viewLink({ kind: 'file', id: stored.item.id! }), version: stored.file.id, created: !existing };
				},
			}), { title: 'Write file', description: 'Create or update a file.' }),
			Object.assign(tool({
				name: 'file_read',
				description: 'Reads a text file by path or id, optionally an older version.',
				parameters: z.object({
					file: z.string().max(300).describe('Path or file id.'),
					version: z.string().max(26).nullable().describe('A version id from the file\'s link, or null for the latest.'),
				}),
				execute: async ({ file, version }) => {
					const library = await options.library();
					const item = await findItem(library, file);
					if (!item) return { error: 'No file has that path or id. Use file_list.' };
					const stored = version ? (await app().media.versions(item)).find(entry => entry.id === version) : await MediaFile.find(item.file!.stringIdOrFail());
					if (!stored) return { error: 'That file has no such version.' };
					if (!/^text\/|\+xml$|\/json$/.test(stored.mimeType ?? '')) return { path: item.path, type: stored.mimeType, error: 'This file is not text. Attached spreadsheets can be read with read_attached_rows.' };
					return { path: item.path, type: stored.mimeType, version: stored.id, ...await readText(stored) };
				},
			}), { title: 'Read file', description: 'Read a file.' }),
			Object.assign(tool({
				name: 'file_list',
				description: 'Lists files, most recently changed first, with their links.',
				parameters: z.object({}),
				execute: async () => ({ files: await listFiles(await options.library(), 200) }),
			}), { title: 'List files', description: 'List files.' }),
			Object.assign(tool({
				name: 'file_delete',
				description: 'Deletes a file and all its versions. Only when a person asked for it.',
				parameters: z.object({ file: z.string().max(300).describe('Path or file id.') }),
				execute: async ({ file }) => {
					const item = await findItem(await options.library(), file);
					if (!item) return { error: 'No file has that path or id.' };
					await app().media.deleteItem(item);
					await changed({ id: item.id!, path: item.path!, deleted: true });
					return { deleted: item.path };
				},
			}), { title: 'Delete file', description: 'Delete a file.' }),
		],
	};
}

/**
 * Which chat and run wrote a version, kept in the version's `meta` so a file can lead back to
 * the conversation that made it. Empty outside an agent run.
 */
export function writtenBy(): { conversation: string; run: string } | null {
	const state = aiExecutionContext.getStore();
	const conversation = state?.conversation.id;
	const run = state?.rootAiRequest.id;
	return conversation && run ? { conversation: String(conversation), run: String(run) } : null;
}
