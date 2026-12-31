import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { CodingCommandResult, CodingCommandRunOptions, CodingWorkspace } from './CodingWorkspace';

/** A folder on this machine. Commands run unsandboxed, so use it only for trusted work. */
export class LocalCodingWorkspace implements CodingWorkspace {
	/**
	 * @param root - Absolute folder the agent works in.
	 * @param maxOutputBytes - Bytes kept from each output stream.
	 */
	constructor(readonly root: string, private readonly maxOutputBytes = 1_000_000) {}

	/** Runs the command with `bash -lc`, streams its output, and kills its process group at the time limit. */
	run(command: string, options: CodingCommandRunOptions): Promise<CodingCommandResult> {
		return new Promise((resolve, reject) => {
			const child = spawn('bash', ['-lc', command], { cwd: this.root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			let kept = { stdout: 0, stderr: 0 };
			let timedOut = false;
			/** Ends the whole process group so background children stop too. */
			const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already exited */ } };
			const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
			options.signal?.addEventListener('abort', kill, { once: true });
			/** Keeps output up to the byte limit. */
			const collect = (stream: 'stdout' | 'stderr', target: Buffer[]) => {
				// Keeps a character split across two chunks whole.
				const decoder = new StringDecoder('utf8');
				return (chunk: Buffer) => {
					if (options.onOutput) { const text = decoder.write(chunk); if (text) options.onOutput({ stream, text }); }
					const room = this.maxOutputBytes - kept[stream];
					if (room <= 0) return;
					target.push(chunk.subarray(0, room));
					kept = { ...kept, [stream]: kept[stream] + Math.min(room, chunk.length) };
				};
			};
			child.stdout.on('data', collect('stdout', stdout));
			child.stderr.on('data', collect('stderr', stderr));
			child.once('error', error => { clearTimeout(timer); reject(error); });
			child.once('close', code => {
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', kill);
				resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), exitCode: timedOut ? null : code, timedOut });
			});
		});
	}

	/** Reads a file, returning null when it does not exist. */
	async readFile(path: string): Promise<string | null> {
		try { return await readFile(join(this.root, path), 'utf8'); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
	}

	/** Writes a file, creating its parent folders. */
	async writeFile(path: string, content: string): Promise<void> {
		const target = join(this.root, path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
	}

	/** Deletes a file. */
	async deleteFile(path: string): Promise<void> { await rm(join(this.root, path)); }

	/** Reads an image through the folder's shell, as large as its output limit allows. */
	readImage(path: string, maxBytes: number): Promise<Uint8Array | null> {
		return readImageThroughShell(this, path, Math.min(maxBytes, Math.floor(this.maxOutputBytes * 3 / 4) - 16));
	}
}

/**
 * Reads an image with the workspace's own `run`, as base64, so a workspace needs no binary
 * file operation and the read goes through the same boundary as every command.
 *
 * @param workspace - Where the image is.
 * @param path - Image path, relative to the workspace root or absolute.
 * @param maxBytes - Largest file to read; keep its base64 (4/3 larger) within the workspace's output limit.
 * @returns The image bytes, or null when the file does not exist.
 */
export async function readImageThroughShell(workspace: Pick<CodingWorkspace, 'run'>, path: string, maxBytes: number): Promise<Uint8Array | null> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Image reads require a bounded byte limit.');
	const quoted = `'${path.replace(/'/g, `'\\''`)}'`;
	const result = await workspace.run(`
if [ ! -f ${quoted} ]; then
	echo missing
else
	db3_image_bytes=$(wc -c < ${quoted}) || exit $?
	if [ "$db3_image_bytes" -gt ${maxBytes} ]; then
		echo large
	else
		printf '%s\\n' "$db3_image_bytes"
		base64 < ${quoted} | tr -d '\\n'
	fi
fi`, { timeoutMs: 15_000 });
	if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `${path} could not be read.`);
	const output = result.stdout.trim();
	if (output === 'missing') return null;
	if (output === 'large') throw new Error(`${path} is larger than ${maxBytes} bytes. Take a viewport-sized screenshot instead of a full-page one.`);
	const separator = output.indexOf('\n');
	const size = Number(output.slice(0, separator < 0 ? output.length : separator));
	const bytes = Buffer.from(separator < 0 ? '' : output.slice(separator + 1), 'base64');
	if (!output || !Number.isSafeInteger(size) || size < 0 || size > maxBytes || bytes.length !== size) {
		throw new Error(`${path} did not return the complete image.`);
	}
	return bytes;
}
