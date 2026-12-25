import type { App } from '@db3.ai/app';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors';
import { requireUser } from './session';

/** Loads and updates Notes preferences on the current authentication identity. */
export function registerAccountPreferences(server: FastifyInstance, application: App): void {
	server.get('/api/account/preferences', async request => {
		const user = await requireUser(application, request);
		return { preferences: { noteView: user.get('noteView') === 'grid' ? 'grid' : 'list' } };
	});
	server.post('/api/account/preferences', { bodyLimit: 32 * 1024 }, async request => {
		const user = await requireUser(application, request);
		const body = request.body;
		const noteView = body && typeof body === 'object' && Object.keys(body).length === 1 && 'noteView' in body
			? body.noteView : undefined;
		if (noteView !== 'list' && noteView !== 'grid') throw new HttpError(400, 'Choose list or grid for the Notes view.');
		user.set('noteView', noteView);
		await user.save();
		return { preferences: { noteView } };
	});
}
