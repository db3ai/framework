import type { App } from '@db3.ai/app';
import { Mail, ResendTransport } from '@db3.ai/app/mail';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NoteWorkspace } from '../models/NoteWorkspace';
import { HttpError } from './errors';
import { workspaceAppId } from './noteWorkspaceApi';
import { ownedWorkspace, type ScopeParams } from './noteWorkspaces';

const path = '/api/note-workspaces/:organization/integration';
const apiKeyInput = z.string().min(1).max(512).refine(key => !/[^\x21-\x7e]/.test(key));
const settingsInput = z.strictObject({ apiKey: apiKeyInput.nullable() });

/** Resolves the current owner and feature admission before opening any integration fields. */
async function authorizedIntegration(app: App, request: FastifyRequest<{ Params: ScopeParams }>) {
	const { actor, email, scope } = await ownedWorkspace(app, request);
	if (!await app.apps.plugins.allows(workspaceAppId, request.params)) {
		throw new HttpError(404, 'Workspace Notes is unavailable.');
	}
	if (!app.config.has('security')) throw new HttpError(503, 'Workspace memo email is unavailable.');
	return { email, workspaceId: scope.id, query: NoteWorkspace.where({ id: scope.id, owner: actor }) };
}

/** Mounts owner-only integration settings and explicit delivery to the owner's email address. */
export function registerWorkspaceIntegration(server: FastifyInstance, app: App): void {
	const from = process.env.DB3_NOTES_INTEGRATION_FROM?.trim();
	const baseUrl = process.env.DB3_NOTES_INTEGRATION_BASE_URL?.trim();

	server.get<{ Params: ScopeParams }>(path, request => app.apps.run(async () => {
		const { query } = await authorizedIntegration(app, request);
		return { configured: await query.whereNotNull('integrationSettings').count() > 0 };
	}));
	server.put<{ Params: ScopeParams }>(path, request => app.apps.run(async () => {
		const { query, workspaceId } = await authorizedIntegration(app, request);
		const input = settingsInput.safeParse(request.body);
		if (!input.success) throw new HttpError(400, 'Enter a valid integration key or null.');
		const { apiKey } = input.data;
		const changed = await query.patch({ integrationSettings: apiKey === null ? null : { apiKey, workspaceId } });
		if (changed === 0 && await query.count() === 0) throw new HttpError(404, 'Workspace not found.');
		return { configured: apiKey !== null };
	}));
	server.post<{ Params: ScopeParams }>(path + '/send-memo', (request, reply) => app.apps.run(async () => {
		const { email, query, workspaceId } = await authorizedIntegration(app, request);
		if (!from) throw new HttpError(503, 'Workspace memo email is unavailable.');
		const workspace = await query.withField('integrationSettings').first();
		if (!workspace) throw new HttpError(404, 'Workspace not found.');
		const settings = workspace.integrationSettings;
		const apiKey = apiKeyInput.safeParse(settings?.workspaceId === workspaceId ? settings.apiKey : undefined);
		if (!apiKey.success) throw new HttpError(409, 'Configure the workspace integration first.');
		const memo = workspace.memo;
		if (!memo?.trim()) throw new HttpError(409, 'Save a memo before sending it.');
		if (!email) throw new HttpError(409, 'The workspace owner needs an email address.');
		try {
			const mail = new Mail({ from, transport: new ResendTransport({ apiKey: apiKey.data, baseUrl }) });
			await mail.send({ to: email, subject: 'Workspace memo', text: memo });
		} catch {
			throw new HttpError(502, 'The workspace memo could not be sent.');
		}
		return reply.code(202).send({ accepted: true });
	}));
}
