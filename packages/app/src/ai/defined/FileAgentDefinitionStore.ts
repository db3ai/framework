import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { AGENT_NAME, parseAgentDefinition, serializeAgentDefinition, type AgentDefinition } from './AgentDefinition';
import { AGENT_FILE, AgentDefinitionConflictError, editAgentFiles, listAgentNames, readAgentSnapshot, readAgentSnapshotSync, recoverAgentEdit } from './fileAgentEdits';

export { AGENT_FILE, INSTRUCTIONS_FILE, AgentDefinitionConflictError } from './fileAgentEdits';

/** An agent's files as read, with a revision of their exact content. */
export interface StoredAgentDefinition {
	definition: AgentDefinition;
	instructions: string;
	/** SHA-256 of both files; a save based on an older revision is refused. */
	revision: string;
	/** Folder relative to the store root, `<name>`. */
	path: string;
}

/**
 * Keeps agents made in the console as files in the app's repo: `db3/agents/<name>/agent.json`
 * and `instructions.md`. Saves publish one revision under the shared filesystem guard.
 */
export class FileAgentDefinitionStore {
	readonly #root: string;

	/** @param root - Directory holding the agent folders, usually `<app>/db3/agents`. */
	constructor(root: string) {
		this.#root = resolve(root);
	}

	/** The directory this store reads and writes. */
	get root(): string {
		return this.#root;
	}

	/** Reads every agent, sorted by name. Folders without an `agent.json` are skipped. */
	async list(): Promise<StoredAgentDefinition[]> {
		const names = await listAgentNames(this.#root);
		const found = await Promise.all(names.map(name => this.read(name)));
		return found.filter((item): item is StoredAgentDefinition => item !== null);
	}

	/**
	 * Reads one agent.
	 * @param name - Agent name.
	 * @returns The stored agent, or null when it has no folder.
	 */
	async read(name: string): Promise<StoredAgentDefinition | null> {
		if (!AGENT_NAME.test(name)) return null;
		const snapshot = await readAgentSnapshot(this.#root, name);
		return snapshot.definition === null ? null : stored(name, snapshot.definition, snapshot.instructions ?? '');
	}

	/**
	 * Writes an agent's files. A new agent needs no revision; changing one needs the revision it
	 * was read at.
	 *
	 * @param input - The definition and its instructions.
	 * @param options - The revision the change is based on, or null for a new agent.
	 */
	async write(input: { definition: unknown; instructions: string }, options: { expectedRevision: string | null }): Promise<StoredAgentDefinition> {
		const files = agentFiles(input);
		const { definition, instructions, revision } = files;
		const name = definition.name;
		await editAgentFiles(this.#root, name, options.expectedRevision, files, (json, prompt) => stored(name, json, prompt).revision);
		return { definition, instructions, revision, path: name };
	}

	/**
	 * Removes an agent's folder, if it is still at the revision it was read at.
	 * @param name - Agent name.
	 * @param expectedRevision - Revision read before.
	 */
	async remove(name: string, expectedRevision: string): Promise<void> {
		if (!AGENT_NAME.test(name)) throw new AgentDefinitionConflictError(name);
		await editAgentFiles(this.#root, name, expectedRevision, null, (json, prompt) => stored(name, json, prompt).revision);
	}

	/**
	 * Restores an abandoned edit under exclusive access to this workspace.
	 * @param name - Name of the interrupted agent edit.
	 * @returns Whether an abandoned guard was present.
	 */
	async recover(name: string): Promise<boolean> {
		if (!AGENT_NAME.test(name)) throw new AgentDefinitionConflictError(name);
		return recoverAgentEdit(this.#root, name);
	}
}

/**
 * Reads one agent synchronously, for constructing a defined agent.
 *
 * @param root - Directory holding the agent folders.
 * @param name - Agent name.
 * @returns The stored agent, or null when it has no files.
 */
export function readAgentDefinitionSync(root: string, name: string): StoredAgentDefinition | null {
	if (!AGENT_NAME.test(name)) return null;
	const snapshot = readAgentSnapshotSync(resolve(root), name);
	return snapshot.definition === null ? null : stored(name, snapshot.definition, snapshot.instructions ?? '');
}

/**
 * The two files for an agent, as they're written: `agent.json` in stable order and the
 * instructions with LF line endings. For hosts that save the files somewhere other than a folder,
 * such as a git branch.
 *
 * @param input - The definition and its instructions.
 * @returns The checked definition, both files' text and the revision they make.
 */
export function agentFiles(input: { definition: unknown; instructions: string }): { definition: AgentDefinition; json: string; instructions: string; revision: string } {
	const definition = parseAgentDefinition(input.definition);
	const json = serializeAgentDefinition(definition);
	const instructions = normalizedInstructions(input.instructions);
	return { definition, json, instructions, revision: revisionFor(json, instructions) };
}

/**
 * Reads an agent from its files' text, for hosts that don't read them from a folder.
 *
 * @param name - The agent's folder name.
 * @param json - `agent.json`.
 * @param instructions - `instructions.md`, or '' when it has none.
 */
export function agentFromFiles(name: string, json: string, instructions: string): StoredAgentDefinition {
	return stored(name, json, instructions);
}

function stored(name: string, json: string, instructions: string): StoredAgentDefinition {
	let parsed: unknown;
	try { parsed = JSON.parse(json); } catch { throw new Error(`db3/agents/${name}/${AGENT_FILE} is not valid JSON.`); }
	const definition = parseAgentDefinition(parsed);
	if (definition.name !== name) throw new Error(`db3/agents/${name}/${AGENT_FILE} names the agent "${definition.name}"; the folder and the name must match.`);
	return { definition, instructions, revision: revisionFor(json, instructions), path: name };
}

/** Line endings as LF and one trailing newline, so the prompt file diffs cleanly. */
function normalizedInstructions(value: string): string {
	const text = String(value ?? '').replace(/\r\n?/g, '\n').trimEnd();
	return text ? `${text}\n` : '';
}

function revisionFor(json: string, instructions: string): string {
	return createHash('sha256').update(json).update('\0').update(instructions).digest('hex');
}
