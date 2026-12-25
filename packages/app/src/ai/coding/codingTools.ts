import { applyDiff, applyPatchTool, shellTool, tool, type ApplyPatchOperation, type Editor, type Shell, type ShellAction, type ShellResult } from '@openai/agents';
import sharp, { type OutputInfo } from 'sharp';
import { z } from 'zod';
import type { AgentRunContext, AgentTool } from '../contracts/Agent';
import { CodingCommands, type CodingCommandOptions } from './codingCommands';
import type { CodingWorkspace } from './CodingWorkspace';

/** Options shared by the coding tools of one agent: the limits of its commands. */
export type CodingToolOptions = CodingCommandOptions;

/** One step of the agent's visible plan. */
const planStep = z.object({
	step: z.string().min(1).max(500),
	status: z.enum(['pending', 'in_progress', 'completed']),
});

/** Largest image file `view_image` reads. */
const MAX_IMAGE_BYTES = 20_000_000;

/** Longest side of the picture the model sees; providers scale larger images down to about this anyway. */
const VIEW_IMAGE_SIDE = 2048;

/**
 * The tools coding models are trained on: the Responses API's native `shell` and
 * `apply_patch`, Codex's `update_plan` and `view_image`, all working through `workspace`,
 * plus `running_command` to wait for or stop a long command `shell` handed back
 * (see {@link CodingCommands}). Make a new set for each run: commands still running
 * when the run ends are stopped.
 */
export function codingTools(workspace: CodingWorkspace, options: CodingToolOptions = {}): AgentTool[] {
	return [
		...codingCommandTools(workspace, options),
		codingFileEditor(workspace),
		codingPlanTool(),
		codingImageViewer(workspace),
	];
}

/**
 * Creates the paired shell and command controls for a single agent turn.
 * Supply only the authorized command runner when the editor and viewer use
 * independent permissions. Closing the shell stops any unfinished command.
 */
export function codingCommandTools(workspace: Pick<CodingWorkspace, 'run'>, options: CodingToolOptions = {}): AgentTool[] {
	const commands = new CodingCommands(workspace, options);
	return [
		Object.assign(shellTool({
			shell: commands.shell(),
			// Never asks for approval; it only learns which call runs next, so its live output reaches that call in the chat.
			needsApproval: async (context, _action, callId) => { if (callId) commands.watch(context.context as AgentRunContext | undefined, callId); return false; },
		}), { title: 'Run command', description: 'Run shell commands in the workspace.', close: () => commands.close() }),
		commands.tool(),
	];
}

/** Exposes the current task plan as a regular, replayable tool call. */
export function codingPlanTool(): AgentTool {
	return Object.assign(tool({
		name: 'update_plan',
		description: 'Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.\nAt most one step can be in_progress at a time.',
		parameters: z.object({
			explanation: z.string().max(2_000).nullable().describe('Optional explanation for this plan update.'),
			plan: z.array(planStep).max(50).describe('The list of steps.'),
		}),
		/** The call carries the displayed plan and the result acknowledges it. */
		execute: async () => 'Plan updated',
	}), { title: 'Update plan', description: 'Show the steps of the current task.' });
}

/** Registers native Responses commands through an application-owned workspace runner. */
export function codingShellTool(workspace: Pick<CodingWorkspace, 'run'>, options: CodingToolOptions = {}): AgentTool {
	return Object.assign(shellTool({ shell: codingShell(workspace, options) }), {
		title: 'Run command',
		description: 'Run shell commands in the workspace.',
	});
}

/** Registers native Responses file edits with an application-owned workspace. */
export function codingFileEditor(workspace: Pick<CodingWorkspace, 'readFile' | 'writeFile' | 'deleteFile'>): AgentTool {
	return Object.assign(applyPatchTool({ editor: codingEditor(workspace) }), {
		title: 'Edit files',
		description: 'Create, change, move or delete files in the workspace.',
	});
}

/** Exposes authorized workspace pictures to the current agent turn. */
export function codingImageViewer(workspace: Pick<CodingWorkspace, 'readImage'>): AgentTool {
	return Object.assign(tool({
		name: 'view_image',
		description: 'Shows you an image file from the workspace, such as a screenshot of the app you are building, so you can check how it looks. Give a path relative to the workspace root or an absolute path. PNG, JPEG, WebP and GIF work. Images larger than 2048 pixels on a side are scaled down, so take viewport-sized screenshots rather than very tall full-page ones.',
		parameters: z.object({ path: z.string().min(1).max(1_000).describe('Image file path.') }),
		/** Reads an image through the adapter and makes it available to the model. */
		execute: async ({ path }) => viewImage(workspace, path),
	}), { title: 'View image', description: 'Look at an image, such as a screenshot.' });
}

/**
 * Reads an image for the model as WebP no larger than {@link VIEW_IMAGE_SIDE}. The first part
 * is JSON naming the image: that is what the conversation keeps, so replayed history never
 * carries image data and the model sees each picture only in the turn that viewed it.
 *
 * @param workspace - Where the image is.
 * @param path - Image path from the model.
 * @returns The image's description and picture, or an error the model can act on.
 */
async function viewImage(workspace: Pick<CodingWorkspace, 'readImage'>, path: string) {
	let bytes: Uint8Array | null;
	try {
		bytes = await workspace.readImage(path.trim(), MAX_IMAGE_BYTES);
	} catch (error) {
		return { status: 'error', message: error instanceof Error ? error.message : `${path} could not be read.` };
	}
	if (!bytes) return { status: 'error', message: `${path} does not exist.` };
	if (bytes.byteLength > MAX_IMAGE_BYTES) return { status: 'error', message: `${path} is larger than ${MAX_IMAGE_BYTES} bytes.` };
	let picture: { data: Buffer; info: OutputInfo };
	try {
		picture = await sharp(bytes, { limitInputPixels: 40_000_000, animated: false })
			.resize({ width: VIEW_IMAGE_SIDE, height: VIEW_IMAGE_SIDE, fit: 'inside', withoutEnlargement: true })
			.webp({ quality: 82 })
			.toBuffer({ resolveWithObject: true });
	} catch (error) {
		return { status: 'error', message: `${path} could not be read as an image: ${error instanceof Error ? error.message : String(error)}` };
	}
	const note = { status: 'success', path, width: picture.info.width, height: picture.info.height, note: 'The picture was shown in the turn that viewed it and is not kept in the conversation.' };
	return [
		{ type: 'text' as const, text: JSON.stringify(note) },
		{ type: 'image' as const, image: { data: picture.data.toString('base64'), mediaType: 'image/webp' }, detail: 'high' as const },
	];
}

/**
 * Runs each command of a `shell` call in order, bounding time and output.
 *
 * @param workspace - Where commands run.
 * @param options - Time and output limits.
 * @returns SDK shell implementation.
 */
function codingShell(workspace: Pick<CodingWorkspace, 'run'>, options: CodingToolOptions): Shell {
	const defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
	const maxTimeoutMs = options.maxTimeoutMs ?? 600_000;
	const maxOutputLength = options.maxOutputLength ?? 20_000;
	return {
		/** Runs commands in order and stops after a timeout. */
		async run(action: ShellAction): Promise<ShellResult> {
			const timeoutMs = Math.min(Math.max(action.timeoutMs ?? defaultTimeoutMs, 1_000), maxTimeoutMs);
			const limit = Math.min(action.maxOutputLength ?? maxOutputLength, maxOutputLength);
			const output: ShellResult['output'] = [];
			for (const command of action.commands) {
				const signal = options.signal?.();
				signal?.throwIfAborted();
				const result = await workspace.run(command, { timeoutMs, signal });
				output.push({
					stdout: boundOutput(result.stdout, limit),
					stderr: boundOutput(result.stderr, limit),
					outcome: result.timedOut ? { type: 'timeout' } : { type: 'exit', exitCode: result.exitCode },
				});
				if (result.timedOut) break;
			}
			return { output, maxOutputLength: action.maxOutputLength };
		},
	};
}

/**
 * Applies `apply_patch` operations through the workspace's file methods.
 *
 * @param workspace - Where files change.
 * @returns SDK editor implementation.
 */
function codingEditor(workspace: Pick<CodingWorkspace, 'readFile' | 'writeFile' | 'deleteFile'>): Editor {
	return {
		/** Creates a file whose diff contains only added lines. */
		async createFile(operation) {
			const path = workspacePath(operation.path);
			if (await workspace.readFile(path) !== null) throw new Error(`${path} already exists.`);
			await workspace.writeFile(path, applyDiff('', operation.diff, 'create'));
			return { status: 'completed', output: `Created ${path}` };
		},
		/** Applies a diff to an existing file, optionally moving it. */
		async updateFile(operation) {
			const path = workspacePath(operation.path);
			const current = await workspace.readFile(path);
			if (current === null) throw new Error(`${path} does not exist.`);
			const next = applyDiff(current, operation.diff);
			const destination = operation.moveTo ? workspacePath(operation.moveTo) : path;
			await workspace.writeFile(destination, next);
			if (destination !== path) await workspace.deleteFile(path);
			return { status: 'completed', output: destination === path ? `Updated ${path}` : `Moved ${path} to ${destination}` };
		},
		/** Deletes an existing file. */
		async deleteFile(operation: Extract<ApplyPatchOperation, { type: 'delete_file' }>) {
			const path = workspacePath(operation.path);
			if (await workspace.readFile(path) === null) throw new Error(`${path} does not exist.`);
			await workspace.deleteFile(path);
			return { status: 'completed', output: `Deleted ${path}` };
		},
	};
}

/**
 * Validates a model-chosen path as a plain path inside the workspace.
 *
 * @param value - Path from the model.
 * @returns Normalized relative path.
 */
export function workspacePath(value: string): string {
	const path = value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
	const parts = path.split('/');
	if (!path || path.startsWith('/') || /^[a-z]:/i.test(path) || parts.some(part => part === '..' || part === '') || path.includes('\0')) {
		throw new Error(`Use a relative path inside the workspace: ${value}`);
	}
	return path;
}

/**
 * Keeps both ends of long output and repairs surrogate pairs split by the UTF-16 limit.
 *
 * @param text - Command output.
 * @param limit - Characters to keep.
 * @returns Bounded output.
 */
function boundOutput(text: string, limit: number): string {
	if (limit <= 0) return '';
	if (text.length <= limit) return text;
	const tail = Math.floor(limit / 2);
	const value = `${text.slice(0, limit - tail)}\n… ${text.length - limit} characters omitted …\n${text.slice(text.length - tail)}`;
	return Buffer.from(value).toString();
}
