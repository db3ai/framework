import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AGENT_NAME } from './AgentDefinition';

/** File with the versioned agent definition. */
export const AGENT_FILE = 'agent.json';
/** Markdown file holding the agent instructions. */
export const INSTRUCTIONS_FILE = 'instructions.md';
const editDirectory = '.db3';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A competing edit or changed revision requires a fresh read before saving. */
export class AgentDefinitionConflictError extends Error {
	/** @param name - Name of the agent being changed. */
	constructor(public readonly name: string) {
		super(`Agent "${name}" changed after it was loaded or is currently being edited.`);
		this.name = 'AgentDefinitionConflictError';
	}
}

const snapshotSchema = z.strictObject({
	folder: z.boolean(), definition: z.string().nullable(), instructions: z.string().nullable(),
}).refine(value => value.folder || (value.definition === null && value.instructions === null));
const stateSchema = z.strictObject({ version: z.literal(1), id: z.string().min(1), before: snapshotSchema.nullable() });
type Snapshot = z.infer<typeof snapshotSchema>;
type EditState = z.infer<typeof stateSchema>;
type Replacement = { json: string; instructions: string };
const absent: Snapshot = { folder: false, definition: null, instructions: null };

/** Reads the last complete pair and retries a single read overtaken by a save. */
export async function readAgentSnapshot(root: string, name: string): Promise<Snapshot> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const state = await readState(root, name);
		if (state?.before) return state.before;
		const snapshot = await readPhysical(root, name).then(value => ({ value }), error => ({ error }));
		const after = await readState(root, name);
		if (after?.before) return after.before;
		if (state?.id === after?.id) {
			if ('error' in snapshot) throw snapshot.error;
			return snapshot.value;
		}
	}
	throw new AgentDefinitionConflictError(name);
}

/** Provides the same snapshot check for synchronous agent construction. */
export function readAgentSnapshotSync(root: string, name: string): Snapshot {
	for (let attempt = 0; attempt < 2; attempt++) {
		const state = readStateSync(root, name);
		if (state?.before) return state.before;
		let snapshot: Snapshot;
		try {
			const folder = join(root, name);
			snapshot = directoryExistsSync(folder) ? {
				folder: true,
				definition: readTextSync(join(folder, AGENT_FILE)),
				instructions: readTextSync(join(folder, INSTRUCTIONS_FILE)),
			} : absent;
		} catch (error) {
			const after = readStateSync(root, name);
			if (after?.before) return after.before;
			if (state?.id !== after?.id) continue;
			throw error;
		}
		const after = readStateSync(root, name);
		if (after?.before) return after.before;
		if (state?.id === after?.id) return snapshot;
	}
	throw new AgentDefinitionConflictError(name);
}

/** Lists candidate names, including the previous revision of a removal in progress. */
export async function listAgentNames(root: string): Promise<string[]> {
	if (!await directoryExists(root, true)) return [];
	const entries = await readdir(root, { withFileTypes: true });
	const names = new Set(entries.filter(entry => entry.isDirectory() && AGENT_NAME.test(entry.name)).map(entry => entry.name));
	const edits = join(root, editDirectory);
	if (await directoryExists(edits)) {
		for (const entry of await readdir(edits, { withFileTypes: true })) {
			if (entry.isDirectory() && entry.name.endsWith('.lock')) {
				const name = entry.name.slice(0, -5);
				if (AGENT_NAME.test(name)) names.add(name);
			}
		}
	}
	return [...names].sort();
}

/** Applies a revision-checked edit under the same on-disk guard used by native editors. */
export async function editAgentFiles(
	root: string, name: string, expectedRevision: string | null, replacement: Replacement | null,
	revision: (definition: string, instructions: string) => string,
): Promise<void> {
	if (replacement) await mkdir(root, { recursive: true });
	else if (!await directoryExists(root, true)) throw new AgentDefinitionConflictError(name);
	await ensureDirectory(join(root, editDirectory), 0o700);
	const lock = lockPath(root, name);
	try { await mkdir(lock, { mode: 0o700 }); }
	catch (error) {
		if (fileCode(error) === 'EEXIST') throw new AgentDefinitionConflictError(name);
		throw error;
	}
	let retainLock = false;
	try {
		if ((await readState(root, name))?.before) throw new Error('An unfinished agent edit needs recovery.');
		const before = await readPhysical(root, name);
		const previousRevision = before.definition === null ? null : revision(before.definition, before.instructions ?? '');
		if (previousRevision !== expectedRevision) throw new AgentDefinitionConflictError(name);
		if (replacement) {
			await stageFile(join(lock, AGENT_FILE), replacement.json, 0o644);
			await stageFile(join(lock, INSTRUCTIONS_FILE), replacement.instructions, 0o644);
		}
		const pending: EditState = { version: 1, id: randomUUID(), before };
		await publishState(root, name, pending);
		try {
			await applyEdit(root, name, replacement !== null);
			await finish(root, name, pending);
		} catch (error) {
			try { await rollback(root, name, pending); }
			catch (recovery) {
				retainLock = true;
				throw new AggregateError([error, recovery], 'The agent edit still needs recovery.');
			}
			throw error;
		}
	} finally {
		if (!retainLock) await rm(lock, { recursive: true, force: true });
	}
}

/** Restores an abandoned edit. The caller must have exclusive access to the workspace. */
export async function recoverAgentEdit(root: string, name: string): Promise<boolean> {
	if (!await directoryExists(join(root, editDirectory))) return false;
	const lock = lockPath(root, name);
	if (!await directoryExists(lock)) return false;
	const state = await readState(root, name);
	if (state?.before) await rollback(root, name, state);
	await rm(lock, { recursive: true, force: true });
	return true;
}

/** Publishes a staged pair or moves the removed folder into the edit guard. */
async function applyEdit(root: string, name: string, replace: boolean): Promise<void> {
	const lock = lockPath(root, name);
	const target = join(root, name);
	if (!replace) {
		await rename(target, join(lock, 'removed'));
		return;
	}
	await ensureDirectory(target, 0o755);
	await rename(join(lock, INSTRUCTIONS_FILE), join(target, INSTRUCTIONS_FILE));
	await rename(join(lock, AGENT_FILE), join(target, AGENT_FILE));
}

/** Restores either the complete removed folder or the prior contents of both files. */
async function rollback(root: string, name: string, state: EditState): Promise<void> {
	const before = state.before;
	if (!before) throw new AgentDefinitionConflictError(name);
	const lock = lockPath(root, name);
	const target = join(root, name);
	const removed = join(lock, 'removed');
	if (await directoryExists(removed)) {
		if (await directoryExists(target)) throw new AgentDefinitionConflictError(name);
		await rename(removed, target);
	} else {
		await restoreFile(lock, join(target, INSTRUCTIONS_FILE), before.instructions);
		await restoreFile(lock, join(target, AGENT_FILE), before.definition);
		if (!before.folder) {
			try { await rmdir(target); }
			catch (error) { if (!missing(error)) throw error; }
		}
	}
	await finish(root, name, state);
}

/** Restores one file through a temporary neighbour, preserving prior absence. */
async function restoreFile(lock: string, destination: string, text: string | null): Promise<void> {
	if (await readText(destination) === text) return;
	if (text === null) {
		await rm(destination, { force: true });
		return;
	}
	const stage = join(lock, `restore-${randomUUID()}`);
	await stageFile(stage, text, 0o644);
	await rename(stage, destination);
}

/** Leaves a unique generation for concurrent readers and discards the previous content. */
async function finish(root: string, name: string, state: EditState): Promise<void> {
	await publishState(root, name, { ...state, before: null });
}

/** Writes the next complete marker through an atomic rename. */
async function publishState(root: string, name: string, state: EditState): Promise<void> {
	const stage = join(lockPath(root, name), `state-${randomUUID()}`);
	await stageFile(stage, JSON.stringify(state), 0o600);
	await rename(stage, statePath(root, name));
}

/** Flushes a newly staged source file before publishing it. */
async function stageFile(path: string, text: string, mode: number): Promise<void> {
	await writeFile(path, text, { flag: 'wx', encoding: 'utf8', flush: true, mode });
}

/** Reads the state marker when the store has edit metadata. */
async function readState(root: string, name: string): Promise<EditState | null> {
	return await directoryExists(join(root, editDirectory)) ? parseState(await readText(statePath(root, name))) : null;
}

/** Checks the same marker for a synchronous runtime reader. */
function readStateSync(root: string, name: string): EditState | null {
	return directoryExistsSync(join(root, editDirectory)) ? parseState(readTextSync(statePath(root, name))) : null;
}

/** Validates edit metadata without putting old instructions in error messages. */
function parseState(text: string | null): EditState | null {
	if (text === null) return null;
	try { return stateSchema.parse(JSON.parse(text)); }
	catch { throw new Error('Invalid agent edit marker.'); }
}

/** Reads the two physical source files, preserving the distinction between missing and blank. */
async function readPhysical(root: string, name: string): Promise<Snapshot> {
	const folder = join(root, name);
	if (!await directoryExists(folder)) return absent;
	const [definition, instructions] = await Promise.all([
		readText(join(folder, AGENT_FILE)), readText(join(folder, INSTRUCTIONS_FILE)),
	]);
	return { folder: true, definition, instructions };
}

/** Returns regular UTF-8 source text or null for a missing file. */
async function readText(path: string): Promise<string | null> {
	try {
		if (!(await lstat(path)).isFile()) throw new Error('An agent source must be a regular file.');
		return utf8.decode(await readFile(path));
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

/** Returns regular UTF-8 source text to the synchronous runtime reader. */
function readTextSync(path: string): string | null {
	try {
		if (!lstatSync(path).isFile()) throw new Error('An agent source must be a regular file.');
		return utf8.decode(readFileSync(path));
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

/** Checks a store directory, following a link only for the application-selected root. */
async function directoryExists(path: string, allowRootLink = false): Promise<boolean> {
	try {
		const metadata = await (allowRootLink ? stat(path) : lstat(path));
		if (!metadata.isDirectory()) throw new Error('An agent path must be a directory.');
		return true;
	} catch (error) {
		if (missing(error)) return false;
		throw error;
	}
}

/** Performs the corresponding directory check for synchronous reads. */
function directoryExistsSync(path: string): boolean {
	try {
		if (!lstatSync(path).isDirectory()) throw new Error('An agent path must be a directory.');
		return true;
	} catch (error) {
		if (missing(error)) return false;
		throw error;
	}
}

/** Creates the directory or checks an existing entry before writing through it. */
async function ensureDirectory(path: string, mode: number): Promise<void> {
	try { await mkdir(path, { mode }); }
	catch (error) {
		if (fileCode(error) !== 'EEXIST' || !await directoryExists(path)) throw error;
	}
}

/** Gets the platform error code used to detect absent files and exclusive locks. */
function fileCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException)?.code;
}

/** Detects a source path that is absent. */
function missing(error: unknown): boolean {
	const code = fileCode(error);
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Builds the private guard path for a validated agent name. */
function lockPath(root: string, name: string): string {
	return join(root, editDirectory, `${name}.lock`);
}

/** Builds the durable marker path for a validated agent name. */
function statePath(root: string, name: string): string {
	return join(root, editDirectory, `${name}.json`);
}
