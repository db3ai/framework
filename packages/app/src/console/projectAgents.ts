import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { AgentDefinitionConflictError, FileAgentDefinitionStore } from '../ai/defined/FileAgentDefinitionStore';
import type { ConsoleAgentLogs, ConsoleAgents, ConsoleAgentTool, AgentDescription } from './ConsoleAgents';
import { ConsoleError } from './ConsoleError';

/** How long listing the app's agents may take before it is reported as stuck. */
const LIST_TIMEOUT_MS = 60_000;
/** Longest playground run. */
const RUN_TIMEOUT_MS = 10 * 60_000;
/** Bounds a single event or the output of an agent metadata command. */
const MAX_COMMAND_TEXT = 8_000_000;

/** Local programs owned by one project. Each array contains an executable followed by literal arguments. */
export interface ProjectAgentCommands {
	list: readonly [string, ...string[]];
	run: readonly [string, ...string[]];
	/** Read-only console history, accepting `conversations`, `messages` or `last-run`. */
	history?: readonly [string, ...string[]];
}

const frameworkCommands: ProjectAgentCommands = {
	list: ['npx', '--no-install', 'db3', 'agents:list', '--json'],
	run: ['npx', '--no-install', 'db3', 'agents:run'],
};

interface ProjectAgentOptions {
	commands?: ProjectAgentCommands;
	environment?: Record<string, string>;
}

interface CommandOutput {
	code: number | null;
	stdout: string;
	stderr: string;
}

/**
 * The Agents screens for an app checked out on this machine. Agent files are read and saved here
 * with the framework's store; anything that needs the app's own code (class agents, its tools,
 * a playground run) goes through the app's own local commands. Nothing is served by the app.
 *
 * @param directory - The app's folder.
 * @param logs - Its conversation and request tables, when its database is reachable.
 * @param options - Local command overrides and project environment values.
 */
export function projectAgents(directory: string, logs: ConsoleAgentLogs | null, options: ProjectAgentOptions = {}): ConsoleAgents & { close(): Promise<void> } {
	const store = new FileAgentDefinitionStore(join(directory, 'db3', 'agents'));
	const commands = options.commands ?? frameworkCommands;
	const environment = options.commands ? options.environment : undefined;
	const owned = new AbortController();
	const running = new Set<Promise<CommandOutput>>();

	/** Starts an owned project command that can also be cancelled by its caller. */
	function execute(command: readonly string[], args: readonly string[], timeout: number, signal?: AbortSignal, onLine?: (line: string) => void): Promise<CommandOutput> {
		const abort = signal ? AbortSignal.any([signal, owned.signal]) : owned.signal;
		const task = launch(directory, [...command, ...args], timeout, abort, environment, onLine);
		running.add(task);
		void task.then(() => running.delete(task), () => running.delete(task));
		return task;
	}

	/** Reads the app's portable history projection when it supplies its own storage. */
	async function history<T>(args: string[], key: string): Promise<T> {
		if (!commands.history) throw new ConsoleError('This project has no agent history command.', 502);
		const output = await execute(commands.history, args, LIST_TIMEOUT_MS);
		const data = lastJson(output.stdout);
		if (output.code !== 0 || !data || !Object.hasOwn(data, key)) throw new ConsoleError(`Couldn't read agent history. ${tail(output.stderr) || 'The history command gave no answer.'}`, 502);
		return data[key] as T;
	}

	return {
		async list() {
			const output = await execute(commands.list, [], LIST_TIMEOUT_MS);
			const parsed = lastJson(output.stdout) as { agents?: AgentDescription[]; tools?: ConsoleAgentTool[] } | null;
			if (output.code !== 0 || !parsed || !Array.isArray(parsed.agents)) throw new ConsoleError(`Couldn't list this app's agents. ${tail(output.stderr || output.stdout) || 'The agent list command gave no answer.'}`, 502);
			return { agents: parsed.agents, tools: parsed.tools ?? [] };
		},
		async save(input, expectedRevision) {
			try {
				const saved = await store.write(input, { expectedRevision });
				return { revision: saved.revision, path: `db3/agents/${saved.path}` };
			} catch (error) {
				if (error instanceof AgentDefinitionConflictError && expectedRevision === null) throw new ConsoleError(`There's already an agent called ${String((input.definition as { name?: unknown }).name)}. Pick another name.`, 409);
				if (error instanceof AgentDefinitionConflictError) throw new ConsoleError('Someone changed this agent since you opened it. Reload it to see their version.', 409);
				throw new ConsoleError(error instanceof Error ? error.message : String(error), 400);
			}
		},
		async run(name, input, emit, signal) {
			const args = [name, '--message', input.message];
			if (input.context && Object.keys(input.context).length) args.push('--context', JSON.stringify(input.context));
			if (input.conversationId) args.push('--conversation', input.conversationId);
			// The run is over at its last event; the process may still take a few seconds to flush
			// traces and exit, which the caller shouldn't wait for.
			let sawEnd = false;
			let ended = () => {};
			const end = new Promise<void>(resolveEnd => { ended = resolveEnd; });
			const finished = execute(commands.run, args, RUN_TIMEOUT_MS, signal, line => {
				const event = parseLine(line);
				if (!event?.type || sawEnd) return;
				if (event.type === 'run.completed' || event.type === 'run.error') { sawEnd = true; ended(); }
				emit(event);
			});
			finished.catch(() => {});
			const output = await Promise.race([finished, end.then(() => null)]);
			if (output && !sawEnd) emit({ type: 'run.error', conversationId: null, aiRequestId: null, traceId: null, error: { message: tail(output.stderr) || 'The run stopped without finishing.' } });
		},
		async conversations(name, limit = 25) {
			const size = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 25;
			return commands.history ? history(['conversations', name, String(size)], 'conversations') : logs ? logs.conversations(name, size) : [];
		},
		messages: async conversationId => commands.history ? history(['messages', conversationId], 'messages') : logs ? logs.messages(conversationId) : [],
		lastRun: async name => commands.history ? history(['last-run', name], 'lastRun') : logs ? logs.lastRun(name) : null,
		async close() {
			owned.abort();
			await Promise.allSettled([...running]);
		},
	};
}

/** Runs one app command in its folder, forwarding stdout without a shell or an unbounded transcript buffer. */
function launch(directory: string, [program, ...args]: string[], timeoutMs: number, signal: AbortSignal, environment?: Record<string, string>, line?: (text: string) => void): Promise<CommandOutput> {
	return new Promise((resolvePromise, reject) => {
		if (signal.aborted) { reject(new ConsoleError('The agent command was cancelled.', 499)); return; }
		const group = process.platform !== 'win32';
		const child = spawn(program!, args, { cwd: directory, env: { ...process.env, ...environment, FORCE_COLOR: '0', NO_COLOR: '1' }, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		let pending = '';
		let failure: ConsoleError | null = null;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		/** Signals only this launch and the children in its own process group. */
		function terminate(kind: NodeJS.Signals): void {
			if (!child.pid) return;
			try { if (group) process.kill(-child.pid, kind); else child.kill(kind); } catch { /* The command already exited. */ }
		}
		/** Gives an owned command a bounded opportunity to drain after cancellation. */
		function stop(): void {
			if (killTimer) return;
			terminate('SIGTERM');
			killTimer = setTimeout(() => terminate('SIGKILL'), 3_000);
		}
		const timer = setTimeout(stop, timeoutMs);
		signal.addEventListener('abort', stop, { once: true });
		/** Releases all listeners and timers after the process closes its streams. */
		function cleanup(): void {
			clearTimeout(timer);
			clearTimeout(killTimer);
			signal.removeEventListener('abort', stop);
		}
		/** Validates a complete event before passing it to the console adapter. */
		function forward(item: string): void {
			if (failure || !line) return;
			if (item.length > MAX_COMMAND_TEXT) failure = new ConsoleError('The agent command returned an oversized event.', 502);
			else {
				try { line(item); } catch { failure = new ConsoleError('The console could not forward an agent event.', 502); }
			}
		}
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			if (failure) return;
			if (!line) {
				if (stdout.length + chunk.length > MAX_COMMAND_TEXT) { failure = new ConsoleError('The agent command returned too much output.', 502); stop(); }
				else stdout += chunk;
				return;
			}
			pending += chunk;
			const lines = pending.split('\n');
			pending = lines.pop() ?? '';
			if (pending.length > MAX_COMMAND_TEXT) { failure = new ConsoleError('The agent command returned an oversized event.', 502); stop(); return; }
			for (const item of lines) forward(item);
			if (failure) stop();
		});
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-20_000); });
		child.on('error', error => { cleanup(); reject(new ConsoleError(`Couldn't launch this app's agent command: ${error.message}`, 502)); });
		child.on('close', code => {
			if (pending) forward(pending);
			cleanup();
			if (failure) { reject(failure); return; }
			resolvePromise({ code, stdout, stderr });
		});
	});
}

/** The last line of output that is a JSON object; app logs on stdout are skipped. */
function lastJson(output: string): Record<string, unknown> | null {
	const start = output.indexOf('{\n  "formatVersion"');
	if (start >= 0) { try { return JSON.parse(output.slice(start)); } catch { /* fall through */ } }
	for (const item of output.split('\n').reverse()) {
		const parsed = parseLine(item);
		if (parsed) return parsed;
	}
	return null;
}

/** Parses one JSON object from the process output, which may also contain application logs. */
function parseLine(line: string): Record<string, unknown> & { type?: string } | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) return null;
	try { const value = JSON.parse(trimmed); return value && typeof value === 'object' ? value : null; } catch { return null; }
}

/** The end of a command's output, for an error message. */
function tail(text: string): string {
	return text.trim().split('\n').slice(-6).join('\n').slice(-1200);
}
