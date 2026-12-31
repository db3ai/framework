import type { App } from '@db3.ai/app';
import { AppRouteError, appOpenApi, appReference, appTools, type AppRoute, type AppRouteEntry } from '@db3.ai/app/apps';
import { registerAppMcp } from '@db3.ai/app/apps/fastify';
import type { FastifyInstance } from 'fastify';
import { MEDIA_ITEM_TYPE, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { app as currentApp } from '@db3.ai/app/server';
import { z } from 'zod';
import { workspaceFileScope } from '../ai/workspaceFileScope';
import { NoteWorkspace } from '../models/NoteWorkspace';
import { workspaceDiskRoutes } from './noteWorkspaceDisks';

export const workspaceAppId = 'workspace_notes';
export const workspaceMcpPath = '/api/note-workspaces/mcp';
const memoPath = '/workspaces/:organization/memo';
const filesPath = '/workspaces/:organization/files';
const uploadBytes = 1_048_576;
const workspaceId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const scopeInput = z.object({ organization: z.string() });
const memoInput = z.strictObject({ text: z.string().max(4096).describe('At most 4096 UTF-8 bytes.') },
	{ error: issue => issue.code === 'unrecognized_keys' ? 'Unrecognized memo fields.' : undefined });
const memoWindow = z.object({ limit: lineNumber(50).optional(), start: lineNumber(4097).default(1) });

/** Parses the same decimal line arguments supplied by browsers and tools. */
function lineNumber(maximum: number) {
	return z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(maximum));
}

/** Slices the memo by one-based line number while preserving its text byte-for-byte within the window. */
function readMemoWindow(text: string, query: z.infer<typeof memoWindow>): string {
	const { limit, start } = query;
	if (start === 1 && limit === undefined) return text;
	return text.split('\n').slice(start - 1, limit === undefined ? undefined : start - 1 + limit).join('\n');
}

/** Excludes private memo and file exchanges from request and response body logging. */
export function privateWorkspaceRoute(url: string): boolean {
	const path = url.split('?', 1)[0] ?? '';
	return path === workspaceMcpPath
		|| path.startsWith('/api/note-workspaces/') && (path.includes('/memo-assistant/')
			|| path.endsWith('/integration') || path.endsWith('/integration/send-memo'))
		|| path.endsWith('/memo') && path.startsWith('/api/note-workspaces/')
		|| path.startsWith('/api/apps/workspace_notes/') && (path.endsWith('/memo') || path.endsWith('/files') || path.includes('/files/') || path.includes('/storage/'));
}

/** Reads the same host-owned record for the private workspace API and its feature actions. */
export async function findOwnedNoteWorkspace(id: string, actor: string) {
	return workspaceId.test(id) ? NoteWorkspace.where({ id, owner: actor }).first() : undefined;
}

/** Applies the workspace's byte limit and persists only the memo field. */
export async function saveWorkspaceMemo(workspace: NoteWorkspace, body: unknown) {
	const input = memoInput.safeParse(body);
	if (!input.success || Buffer.byteLength(input.data.text) > 4096) {
		throw new AppRouteError(400, 'Enter a memo up to 4096 bytes.');
	}
	workspace.memo = input.data.text;
	await workspace.save();
	return { text: input.data.text };
}

/** Protects each invocation with current workspace ownership. */
async function requiredWorkspace(id: string, actor: string) {
	const workspace = await findOwnedNoteWorkspace(id, actor);
	if (!workspace) throw new AppRouteError(404, 'Workspace not found.');
	return workspace;
}

/** Declares the same feature actions for HTTP, documentation and tool dispatch. */
export const workspaceFeatureRoutes: readonly AppRoute[] = [
	{
		method: 'GET', path: memoPath, summary: 'Read the workspace memo.', risk: 'private', input: { params: scopeInput, query: memoWindow },
		/** Reads the memo for the verified viewer. */
		async handle({ actor, params, query }) {
			const workspace = await requiredWorkspace(params.organization!, actor.id);
			return { text: readMemoWindow(workspace.memo ?? '', query as z.infer<typeof memoWindow>) };
		},
	},
	{
		method: 'PUT', path: memoPath, summary: 'Replace the workspace memo.', risk: 'change', secretInput: true,
		input: { params: scopeInput, body: memoInput },
		/** Saves the memo in the same owner-scoped record used by the workspace panel. */
		async handle({ actor, params, body }) {
			return saveWorkspaceMemo(await requiredWorkspace(params.organization!, actor.id), body);
		},
	},
	{
		method: 'POST', path: filesPath, status: 201, summary: 'Upload a private workspace file.', risk: 'change', secretInput: true,
		input: { params: scopeInput },
		upload: {
			types: ['markdown', 'text', 'pdf', 'png'], maxBytes: uploadBytes, folderPath: '/imports',
			/** Authorizes the same workspace library before the media manager reads the file. */
			async library({ actor, params }) {
				const workspace = await requiredWorkspace(params.organization!, actor.id);
				const application = currentApp();
				return application.media.libraryFor({
					...workspaceFileScope(workspace.id!),
					defaultDisk: application.config.get<string | null>('notes.filesDisk', null),
				});
			},
		},
		/** Returns the stable file link and the revision committed by the upload. */
		async handle({ file }) {
			if (!file) throw new Error('Workspace upload did not supply a committed file.');
			const item = await MediaItem.where({
				library: file.library, ...(file.item ? { id: file.item } : { file }), type: MEDIA_ITEM_TYPE.file,
			}).first();
			if (!item?.id) throw new Error('Workspace upload did not create a visible item.');
			if (!file.item) {
				file.item = item.id;
				await file.save();
			}
			return { file: { id: item.id, version: file.id, name: file.name, path: item.path, mimeType: file.mimeType, size: file.size } };
		},
	},
	{
		method: 'GET', path: filesPath + '/:file', summary: 'Read a private workspace file or its versions.', risk: 'private',
		input: { params: z.object({ organization: z.string(), file: z.string() }) },
		download: {
			/** Uses the same private library as the workspace's file editor and assistant. */
			async library({ actor, params }) {
				const workspace = await requiredWorkspace(params.organization!, actor.id);
				const library = await MediaLibrary.where(workspaceFileScope(workspace.id!)).first();
				if (!library) throw new AppRouteError(404, 'That file is no longer available.');
				return library;
			},
		},
	},
	...workspaceDiskRoutes(requiredWorkspace),
];

/** Gives both tool transports the same scoped memo actions and argument contract. */
export function selectWorkspaceMemoTools(entries: readonly AppRouteEntry[]) {
	return appTools(entries, { risks: ['private', 'change'], fixed: ['organization'], include: entry => entry.appId === workspaceAppId && entry.route.path === memoPath });
}

/** Publishes the feature's live route metadata and optionally mounts its scoped tool transport. */
export function registerWorkspaceRouteReference(server: FastifyInstance, app: App, origin: string, workspace: string) {
	const entries = app.apps.routes().filter(entry => entry.appId === workspaceAppId);
	const tools = workspaceId.test(workspace) ? selectWorkspaceMemoTools(entries) : [];
	const spec = appOpenApi(entries, { info: { title: 'Notes Workspace API', version: '1' }, tools });
	server.get('/api/note-workspaces/openapi.json', async () => spec);
	server.get('/api/note-workspaces/reference.md', async (_request, reply) => reply.type('text/markdown').send(appReference(spec)));
	if (!tools.length) return;
	registerAppMcp(server, app.apps, {
		path: workspaceMcpPath, origin, tools,
		serverInfo: { name: 'notes-workspace', title: 'Notes Workspace', version: '1' },
		/** Binds scope to the configured workspace and verifies an explicit bearer session. */
		async authorize(request) {
			const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
			const actor = bearer ? await app.auth.authenticateToken(bearer, { ipAddress: request.ip }) : null;
			if (!actor?.id) throw new AppRouteError(401, 'Please sign in.');
			if (!await findOwnedNoteWorkspace(workspace, actor.id)) throw new AppRouteError(403, 'Workspace access is required.');
			return { actor: { id: actor.id }, params: { organization: workspace } };
		},
	});
}
