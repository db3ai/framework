import type { App } from '@db3.ai/app';
import { AppRouteError, type PluginScope } from '@db3.ai/app/apps';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { NoteWorkspace } from '../models/NoteWorkspace';
import { HttpError } from './errors';
import { findOwnedNoteWorkspace, saveWorkspaceMemo, workspaceAppId } from './noteWorkspaceApi';
import { requireUser } from './session';

const appId = workspaceAppId;
const directory = '/api/note-workspaces';
const setting = `${directory}/:organization/plugin`;
const memo = `${directory}/:organization/memo`;

export type ScopeParams = { organization: string };

/** Audits the current owner before returning the scope used by the feature's availability gate. */
export async function ownedWorkspace(app: App, request: FastifyRequest<{ Params: ScopeParams }>) {
	const actor = await requireUser(app, request);
	const id = request.params.organization;
	const workspace = await findOwnedNoteWorkspace(id, actor.id!);
	if (!workspace) throw new HttpError(404, 'Workspace not found.');
	const scope: PluginScope = { type: 'organization', id };
	return { actor: actor.id!, email: actor.email, scope, workspace };
}

/** Reads one exact JSON field without implicit type coercion or caller-supplied ownership. */
function requestedValue(body: unknown, key: string): unknown {
	if (!body || typeof body !== 'object' || Array.isArray(body)
		|| Object.keys(body).length !== 1 || !Object.hasOwn(body, key)) return undefined;
	return (body as Record<string, unknown>)[key];
}

/** Exposes host-owned workspaces and an activation-guarded memo using the normal Notes session. */
export function registerNoteWorkspaces(server: FastifyInstance, app: App): void {
	server.get(directory, async (request, reply) => {
		const actor = await requireUser(app, request);
		const workspaces = await NoteWorkspace.where('owner', actor.id!).orderBy('name').orderBy('id').all();
		reply.header('Cache-Control', 'private, no-store');
		return { workspaces: workspaces.map(workspace => ({ id: workspace.id, name: workspace.name })) };
	});
	server.get<{ Params: ScopeParams }>(`${directory}/:organization/app-navigation`, async (request, reply) => {
		const { actor, scope } = await ownedWorkspace(app, request);
		reply.header('Cache-Control', 'private, no-store');
		return app.apps.navigation({ actor: { id: actor }, organisationId: scope.id });
	});
	server.post(directory, async (request, reply) => {
		const actor = await requireUser(app, request);
		const value = requestedValue(request.body, 'name');
		const name = typeof value === 'string' ? value.trim() : '';
		if (!name || Buffer.byteLength(name) > 80) throw new HttpError(400, 'Enter a workspace name.');
		const workspace = NoteWorkspace.create({ owner: actor.id!, name });
		await workspace.save();
		return reply.code(201).send({ workspace: { id: workspace.id, name } });
	});
	server.get<{ Params: ScopeParams }>(setting, request => app.apps.run(async () => {
		const { scope } = await ownedWorkspace(app, request);
		const state = (await app.apps.plugins.list(scope)).find(plugin => plugin.appId === appId);
		if (!state) throw new HttpError(404, 'Workspace Notes is unavailable.');
		return state;
	}));
	server.put<{ Params: ScopeParams }>(setting, request => app.apps.run(async () => {
		const { actor, scope } = await ownedWorkspace(app, request);
		const active = requestedValue(request.body, 'active');
		if (typeof active !== 'boolean') throw new HttpError(400, 'Choose whether the plugin is active.');
		try {
			return await (active
				? app.apps.plugins.activate(appId, scope, { id: actor })
				: app.apps.plugins.deactivate(appId, scope, { id: actor }));
		} catch (error) {
			if (error instanceof AppRouteError) throw new HttpError(error.statusCode, error.message);
			throw error;
		}
	}));
	server.get<{ Params: ScopeParams }>(memo, request => app.apps.run(async () => {
		const { workspace } = await ownedWorkspace(app, request);
		if (!await app.apps.plugins.allows(appId, request.params)) throw new HttpError(404, 'Workspace Notes is unavailable.');
		return { text: workspace.memo ?? '' };
	}));
	server.put<{ Params: ScopeParams }>(memo, request => app.apps.run(async () => {
		const { workspace } = await ownedWorkspace(app, request);
		if (!await app.apps.plugins.allows(appId, request.params)) throw new HttpError(404, 'Workspace Notes is unavailable.');
		try {
			return await saveWorkspaceMemo(workspace, request.body);
		} catch (error) {
			if (error instanceof AppRouteError) throw new HttpError(error.statusCode, error.message);
			throw error;
		}
	}));
}
