import type { Readable } from 'node:stream';
import { AppRouteError, type AppRoute, type AppRouteContext } from '@db3.ai/app/apps';
import { app } from '@db3.ai/app/server';
import { normalizeStoragePath } from '@db3.ai/app/storage';
import { z } from 'zod';

const filePath = '/workspaces/:organization/storage/file';
const importPath = '/workspaces/:organization/storage/import';
const input = {
	params: z.object({ organization: z.string() }),
	query: z.object({ disk: z.string().optional(), path: z.string().optional() }),
};

/** Declares app-owned file uploads and their private read under the Notes workspace feature. */
export function workspaceDiskRoutes(requireWorkspace: (id: string, actor: string) => Promise<unknown>): readonly AppRoute[] {
	/** Checks the path and selected host disk inside the authenticated workspace prefix. */
	async function destination({ actor, params, query, fileName }: Omit<AppRouteContext<unknown>, 'body' | 'file'>) {
		const workspace = params.organization!;
		await requireWorkspace(workspace, actor.id);
		const storage = app().storage;
		const disk = query.disk ?? storage.defaultDiskName;
		if (typeof disk !== 'string' || !storage.diskNames().includes(disk)) {
			throw new AppRouteError(404, 'That storage disk is unavailable.');
		}
		const path = workspaceDiskPath(query.path ?? fileName ?? '');
		return { disk: storage.disk(disk), path, key: 'workspace-disk/' + workspace + path };
	}

	/** Confirms the app-owned destination before receiving the upload. */
	async function accept(context: Omit<AppRouteContext<unknown>, 'body' | 'file'>): Promise<void> {
		await destination(context);
	}

	/** Writes the complete admitted file using the Notes storage provider. */
	async function write(context: AppRouteContext<unknown>) {
		const target = await destination(context);
		await target.disk.writeStream(target.key, context.body as Readable);
		return { disk: target.disk.name, path: target.path };
	}

	/** Streams a file only after its current workspace owner has been verified. */
	async function read(context: AppRouteContext<unknown>) {
		const target = await destination(context);
		if (!await target.disk.exists(target.key)) throw new AppRouteError(404, 'That file is unavailable.');
		return target.disk.readStream(target.key);
	}

	return [
		{
			method: 'POST', path: filePath, status: 201, summary: 'Write a file to the workspace disk.', risk: 'change', secretInput: true,
			input, upload: { types: 'any', maxBytes: 1_048_576, accept }, handle: write,
		},
		{ method: 'GET', path: filePath, summary: 'Read a file from the workspace disk.', risk: 'private', input, handle: read },
		{
			method: 'POST', path: importPath, status: 201, summary: 'Import a text or PDF file to the workspace disk.', risk: 'change', secretInput: true,
			input, upload: { types: ['text', 'pdf'], maxBytes: 64 * 1024, maxBytesByType: { pdf: 128 * 1024 }, accept }, handle: write,
		},
	];
}

/** Converts an entered path into a portable slash-prefixed file path. */
function workspaceDiskPath(requested: unknown): string {
	const invalid = () => new AppRouteError(400, 'That path is not valid.');
	if (typeof requested !== 'string' || requested.length > 1024 || /[\0\\]/.test(requested)) throw invalid();
	const parts = requested.split('/').filter(Boolean);
	if (!parts.length) throw new AppRouteError(400, 'Choose a file or folder.');
	if (parts.some(part => part === '.' || part === '..' || part.length > 255)) throw invalid();
	try {
		return '/' + normalizeStoragePath(parts.join('/'));
	} catch {
		throw invalid();
	}
}
