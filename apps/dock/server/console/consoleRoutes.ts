import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { ConsoleError } from '@db3.ai/app/console';
import { registerConsoleRoutes as registerRoutes } from '@db3.ai/app/console/fastify';
import { openProjectConsole, type ProjectConsole } from '@db3.ai/app/console/project';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { Dock } from '../Dock.js';
import { APP_PROFILE_FILE, AppProfileError } from '../../shared/appProfile.js';
import { readAppProfile } from '../projects/readAppProfile.js';

/** One project's open console and its observed local configuration. */
type Opened = { path: string; revision: string; console: Promise<ProjectConsole> };

/**
 * Serves the console (Database, Storage, Flows) for each project at `/api/projects/:id/console`.
 * Dock opens the project itself, from its folder: the database its `.env` names, its local
 * storage and its `db3/` definitions. The project can be stopped while the console is open.
 * Its console is reopened when the local configuration changes.
 *
 * @param server - Dock's HTTP server, which only listens on this machine.
 * @param dock - Opened Dock.
 */
export async function registerConsoleRoutes(server: FastifyInstance, dock: Dock): Promise<void> {
	const opened = new Map<string, Opened>();
	const retiring = new Set<Promise<void>>();

	/** Opens or reuses the console for this request's selected project. */
	async function open(request: FastifyRequest) {
		const id = (request.params as { id?: string }).id ?? '';
		const project = dock.state().projects.find(item => item.id === id);
		if (!project) throw new ConsoleError('That project is not in Dock.', 404);
		const revision = (await Promise.all(['.env', APP_PROFILE_FILE].map(file => fingerprint(join(project.path, file))))).join('/');
		const known = opened.get(id);
		if (known && known.path === project.path && known.revision === revision) return (await known.console).services;
		if (known) {
			const closing = close(known);
			retiring.add(closing);
			void closing.then(() => retiring.delete(closing));
		}
		const console = readAppProfile(project.path).then(profile => openProjectConsole(project.path, {
			name: project.name, agentCommands: profile?.agentCommands,
		})).catch(error => {
			if (error instanceof AppProfileError) throw new ConsoleError(error.message, 400);
			throw error;
		});
		const next: Opened = { path: project.path, revision, console };
		opened.set(id, next);
		void next.console.catch(() => { if (opened.get(id) === next) opened.delete(id); });
		return (await next.console).services;
	}

	server.addHook('preClose', async () => {
		await Promise.all([...retiring, ...[...opened.values()].map(close)]);
	});
	await registerRoutes(server, '/api/projects/:id/console', open);
}

/** Tracks replacement or edit of a configuration file without opening it on every request. */
async function fingerprint(file: string): Promise<string> {
	return stat(file).then(info => `${info.ino}:${info.mtimeMs}:${info.size}`, () => 'none');
}

/** Closes a project and reaps its owned processes even if opening failed. */
async function close(entry: Opened): Promise<void> {
	await entry.console.then(item => item.close()).catch(() => {});
}
