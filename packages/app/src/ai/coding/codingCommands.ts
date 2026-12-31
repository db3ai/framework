import { tool, type Shell, type ShellAction, type ShellResult } from '@openai/agents';
import { z } from 'zod';
import type { AgentRunContext, AgentTool } from '../contracts/Agent';
import type { CodingCommandResult, CodingWorkspace } from './CodingWorkspace';

/** Time and output limits of the coding agent's commands. */
export interface CodingCommandOptions {
	/** Time limit for a command when the model does not ask for one. Defaults to ten minutes. */
	defaultTimeoutMs?: number;
	/** Upper bound for any command's time limit. Defaults to thirty minutes. */
	maxTimeoutMs?: number;
	/**
	 * How long a `shell` call waits before it hands a still-running command back to the model,
	 * with its output so far, so the model can decide to keep waiting or stop it. Defaults to 30 seconds.
	 */
	checkInMs?: number;
	/**
	 * Characters kept from each command's stdout and stderr. Defaults to 20,000. A `shell` call
	 * may ask for less; when it asks for more, output is still cut here, and the result echoes the
	 * call's own `max_output_length` because the Responses API refuses a result whose value differs.
	 */
	maxOutputLength?: number;
	/** Returns the active run's signal so Stop also ends a running command. */
	signal?: () => AbortSignal | undefined;
}

/** Characters of recent output shown to people while a command runs. */
const LIVE_TAIL = 4_000;

/** Least time between two live-output updates to people. */
const LIVE_EVERY_MS = 2_000;

/** Longest single `running_command` wait. */
const MAX_WAIT_SECONDS = 300;

/** Who sees a command's live output: the `shell` call people watch in the chat. */
interface Watcher { callId: string; context?: AgentRunContext }

/** One command started by `shell`, kept while it runs so the model can wait for it or stop it. */
class RunningCommand {
	readonly startedAt = Date.now();
	/** stdout and stderr as they arrived, interleaved like a terminal. */
	private output = '';
	/** How much of `output` the model has already been shown. */
	private shown = 0;
	private lastOutputAt = Date.now();
	private liveTimer: ReturnType<typeof setTimeout> | undefined;
	private liveSentAt = 0;
	readonly controller = new AbortController();
	result: CodingCommandResult | undefined;
	readonly done: Promise<CodingCommandResult>;

	constructor(readonly id: number, readonly command: string, readonly timeoutMs: number, workspace: Pick<CodingWorkspace, 'run'>, private readonly watcher: Watcher | undefined) {
		this.done = workspace.run(command, { timeoutMs, signal: this.controller.signal, onOutput: chunk => { this.receive(chunk.text); } })
			.then(result => { this.result = result; return result; })
			.finally(() => { clearTimeout(this.liveTimer); this.sendLive(); });
	}

	/** Seconds since the command started. */
	get seconds(): number { return Math.round((Date.now() - this.startedAt) / 1000); }

	/** Seconds since the command last printed anything. */
	get quietSeconds(): number { return Math.round((Date.now() - this.lastOutputAt) / 1000); }

	/** Output the model has not seen yet, and marks it seen. */
	unseen(): string {
		const text = this.output.slice(this.shown);
		this.shown = this.output.length;
		return text;
	}

	/** Keeps streamed output and tells people about it, at most every {@link LIVE_EVERY_MS}. */
	private receive(text: string): void {
		this.output += text;
		// Keep memory bounded on chatty commands; the model sees the latest output anyway.
		if (this.output.length > 2_000_000) { const cut = this.output.length - 1_000_000; this.output = this.output.slice(cut); this.shown = Math.max(0, this.shown - cut); }
		this.lastOutputAt = Date.now();
		if (this.liveTimer) return;
		this.liveTimer = setTimeout(() => { this.liveTimer = undefined; this.sendLive(); }, Math.max(0, LIVE_EVERY_MS - (Date.now() - this.liveSentAt)));
	}

	/** Sends the command's recent output to the chat as progress of its `shell` call. */
	private sendLive(): void {
		if (!this.watcher?.context?.emitToolProgress || !this.output) return;
		this.liveSentAt = Date.now();
		const tail = this.output.length > LIVE_TAIL ? this.output.slice(-LIVE_TAIL) : this.output;
		void Promise.resolve(this.watcher.context.emitToolProgress({
			toolCallId: this.watcher.callId,
			toolName: 'shell',
			message: this.result ? `Finished after ${this.seconds} s` : `Running for ${this.seconds} s`,
			data: { command: this.command, output: tail, seconds: this.seconds, running: !this.result },
		})).catch(() => undefined);
	}
}

/**
 * The coding agent's commands. `shell` waits up to `checkInMs` for each command; one still
 * running then returns to the model with its output so far, how long it has run and how long it
 * has been quiet, and keeps running. The model looks at that and decides, with `running_command`,
 * to wait longer or stop it. Commands still running when the turn ends are stopped.
 */
export class CodingCommands {
	private readonly running = new Map<number, RunningCommand>();
	private sequence = 0;
	/** The `shell` call about to run, captured from the SDK's approval check that precedes it. */
	private watcher: Watcher | undefined;
	private readonly defaultTimeoutMs: number;
	private readonly maxTimeoutMs: number;
	private readonly checkInMs: number;
	private readonly maxOutputLength: number;

	constructor(private readonly workspace: Pick<CodingWorkspace, 'run'>, private readonly options: CodingCommandOptions = {}) {
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? 600_000;
		this.maxTimeoutMs = options.maxTimeoutMs ?? 1_800_000;
		this.checkInMs = options.checkInMs ?? 30_000;
		this.maxOutputLength = options.maxOutputLength ?? 20_000;
	}

	/**
	 * Remembers which `shell` call runs next. The Agents SDK asks this right before it calls
	 * {@link Shell.run}, one call at a time, and `run` receives no call id of its own.
	 */
	watch(context: AgentRunContext | undefined, callId: string): void { this.watcher = { callId, context }; }

	/** The SDK shell: runs each command in order and stops at the first that cannot finish in time. */
	shell(): Shell {
		return {
			run: async (action: ShellAction): Promise<ShellResult> => {
				const timeoutMs = Math.min(Math.max(action.timeoutMs ?? this.defaultTimeoutMs, 1_000), this.maxTimeoutMs);
				const limit = Math.min(action.maxOutputLength ?? this.maxOutputLength, this.maxOutputLength);
				const watcher = this.watcher;
				this.watcher = undefined;
				const output: ShellResult['output'] = [];
				for (const [index, text] of action.commands.entries()) {
					const command = this.start(text, timeoutMs, watcher);
					const result = await this.waitFor(command, this.checkInMs);
					if (!result) {
						const skipped = action.commands.length - index - 1;
						output.push({ stdout: boundOutput(command.unseen(), limit), stderr: this.checkIn(command, skipped), outcome: { type: 'timeout' } });
						break;
					}
					this.running.delete(command.id);
					command.unseen();
					output.push({ stdout: boundOutput(result.stdout, limit), stderr: boundOutput(result.stderr, limit), outcome: result.timedOut ? { type: 'timeout' } : { type: 'exit', exitCode: result.exitCode } });
					if (result.timedOut) break;
				}
				// The Responses API requires the result to repeat the call's value exactly, even when
				// output was cut shorter; a call without one gets a result without one.
				return { output, maxOutputLength: action.maxOutputLength };
			},
		};
	}

	/** `running_command`: waits longer for a command `shell` handed back, or stops it. */
	tool(): AgentTool {
		return Object.assign(tool({
			name: 'running_command',
			description: 'Waits for, or stops, a command that `shell` reported as still running. "wait" returns as soon as the command ends, or after `seconds` with its new output, so you can look again. "stop" ends the command and everything it started.',
			parameters: z.object({
				id: z.number().int().describe('The command number `shell` gave.'),
				action: z.enum(['wait', 'stop']),
				seconds: z.number().int().min(5).max(MAX_WAIT_SECONDS).nullable().describe('Longest time to wait before looking again. Defaults to 60.'),
			}),
			execute: async ({ id, action, seconds }) => {
				const command = this.running.get(id);
				if (!command) return `There is no running command ${id}. It has already ended and its result was reported, or it was never started.`;
				if (action === 'stop') {
					command.controller.abort();
					const result = await this.waitFor(command, 10_000);
					this.running.delete(id);
					return `Stopped command ${id} after ${command.seconds} s.${outputSection(command.unseen() || result?.stdout || '', this.maxOutputLength)}`;
				}
				const result = await this.waitFor(command, (seconds ?? 60) * 1000);
				if (!result) return `${this.checkIn(command, 0)}${outputSection(command.unseen(), this.maxOutputLength)}`;
				this.running.delete(id);
				const streamed = command.unseen();
				const outcome = result.timedOut ? `was stopped at its ${Math.round(command.timeoutMs / 1000)} s time limit` : `exited with code ${result.exitCode ?? 'unknown'}`;
				// Workspaces that cannot stream report everything at the end.
				const rest = streamed || [result.stdout, result.stderr].filter(Boolean).join('\n');
				return `Command ${id} ${outcome} after ${command.seconds} s.${outputSection(rest, this.maxOutputLength)}`;
			},
		}), { title: 'Wait for command', description: 'Wait for a long command, or stop it.' });
	}

	/** Stops every command still running, such as when the turn ends. */
	async close(): Promise<void> {
		const commands = [...this.running.values()];
		this.running.clear();
		for (const command of commands) command.controller.abort();
		await Promise.all(commands.map(command => this.waitFor(command, 10_000)));
	}

	/** Starts one command, ended by the run's Stop as well as its own. */
	private start(text: string, timeoutMs: number, watcher: Watcher | undefined): RunningCommand {
		const signal = this.options.signal?.();
		// Stop between commands of one call starts none of the rest.
		signal?.throwIfAborted();
		const command = new RunningCommand(++this.sequence, text, timeoutMs, this.workspace, watcher);
		const stop = () => { command.controller.abort(); };
		signal?.addEventListener('abort', stop, { once: true });
		void command.done.catch(() => undefined).finally(() => { signal?.removeEventListener('abort', stop); });
		this.running.set(command.id, command);
		return command;
	}

	/** The command's result once it ends, or undefined after `ms`; failures become a result. */
	private waitFor(command: RunningCommand, ms: number): Promise<CodingCommandResult | undefined> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ended = command.done.catch((error: unknown): CodingCommandResult => ({ stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: null, timedOut: false }));
		const later = new Promise<undefined>(resolve => { timer = setTimeout(() => { resolve(undefined); }, ms); });
		return Promise.race([ended, later]).finally(() => { clearTimeout(timer); });
	}

	/** What the model is told about a command that is still running, so it can judge what to do. */
	private checkIn(command: RunningCommand, skipped: number): string {
		const limit = Math.round(command.timeoutMs / 1000);
		return [
			`Command ${command.id} is still running after ${command.seconds} s; it printed nothing for the last ${command.quietSeconds} s. It is stopped at its ${limit} s limit.${skipped ? ` The ${skipped} command(s) after it in this call did not run.` : ''}`,
			`Look at its output so far and decide: if it is making progress, wait with running_command {"id":${command.id},"action":"wait"}; if it is stuck, repeating itself, or slower than the result is worth, stop it with "action":"stop" and run something narrower, such as only the tests for the code you changed.`,
		].join('\n');
	}
}

/** A labelled block of output, or nothing when there is none. */
function outputSection(text: string, limit: number): string {
	return text.trim() ? `\n\nOutput:\n${boundOutput(text, limit)}` : '';
}

/**
 * Keeps both ends of long output and repairs surrogate pairs split by the UTF-16 limit.
 *
 * @param text - Command output.
 * @param limit - Characters to keep.
 * @returns Bounded output.
 */
export function boundOutput(text: string, limit: number): string {
	if (limit <= 0) return '';
	if (text.length <= limit) return text;
	const tail = Math.floor(limit / 2);
	const value = `${text.slice(0, limit - tail)}\n… ${text.length - limit} characters omitted …\n${text.slice(text.length - tail)}`;
	return Buffer.from(value).toString();
}
