import type { CodingCommandResult, CodingCommandRunOptions } from '@db3.ai/app/ai';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const MAX_STREAM_BYTES = 1_000_000;

/** Routes a command to the operator's runner without invoking a shell in Notes. */
export function runCodingCommand(
	executable: string, directory: string, command: string, options: CodingCommandRunOptions,
): Promise<CodingCommandResult> {
	if (!isAbsolute(executable)) throw new Error('DB3_NOTES_SHELL_RUNNER must name an absolute executable path.');
	const { signal } = options;
	signal?.throwIfAborted();

	return new Promise((resolve, reject) => {
		const child = spawn(executable, [command], {
			cwd: directory, env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
		});
		const stdout = capture(child.stdout, 'stdout', options.onOutput);
		const stderr = capture(child.stderr, 'stderr', options.onOutput);
		let timedOut = false;
		let drain: ReturnType<typeof setTimeout> | undefined;
		/** Stops the controlled gateway process on cancellation. */
		const stop = () => { child.kill('SIGKILL'); };
		const deadline = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
		signal?.addEventListener('abort', stop, { once: true });
		/** Releases the timers and cancellation listener when this invocation ends. */
		const cleanup = () => {
			clearTimeout(deadline);
			clearTimeout(drain);
			signal?.removeEventListener('abort', stop);
		};
		child.once('exit', () => {
			clearTimeout(deadline);
			drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1_000);
		});
		child.once('error', error => { cleanup(); reject(error); });
		child.once('close', exitCode => {
			cleanup();
			if (signal?.aborted) reject(signal.reason);
			else resolve({ stdout: stdout(), stderr: stderr(), exitCode, timedOut });
		});
	});
}

/** Drains a runner pipe while retaining a bounded prefix. */
function capture(stream: NodeJS.ReadableStream, channel: 'stdout' | 'stderr', emit: CodingCommandRunOptions['onOutput']): () => string {
	const decoder = new StringDecoder('utf8');
	const chunks: Buffer[] = [];
	let kept = 0;
	stream.on('data', (chunk: Buffer) => {
		if (kept >= MAX_STREAM_BYTES) return;
		const part = chunk.subarray(0, MAX_STREAM_BYTES - kept);
		const text = decoder.write(part);
		if (text) emit?.({ stream: channel, text });
		chunks.push(part);
		kept += part.length;
	});
	stream.once('end', () => {
		const tail = decoder.end();
		if (tail) emit?.({ stream: channel, text: tail });
	});
	return () => Buffer.concat(chunks).toString('utf8');
}
