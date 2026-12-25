import type { FastifyInstance } from 'fastify';
import type { App } from '@db3.ai/app';
import type { InAppScope, InAppTransition } from '@db3.ai/app/in-app/contracts';
import { requireUser } from './session';

const itemId = { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } as const;
const noteId = { type: 'string', pattern: '^[0-7][0-9A-HJKMNP-TV-Z]{25}$' } as const;
const scopeQuery = { type: 'object', additionalProperties: false, properties: { noteId } } as const;

/** Maps a requested note to the scoped inbox whose policy will check current ownership. */
function scopeFor(note?: string): InAppScope {
	return note ? { type: 'note', id: note } : { type: 'account' };
}

/** Registers the authenticated account inbox and a fixed, self-addressed demo producer. */
export function registerInAppRoutes(server: FastifyInstance, application: App) {
	server.get<{ Querystring: { before?: string; view?: 'inbox' | 'banners' | 'unread'; noteId?: string; limit?: number } }>('/api/inbox', { schema: {
		querystring: { ...scopeQuery, properties: { noteId, before: itemId, view: { enum: ['inbox', 'banners', 'unread'] }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
	} }, async request => {
		await requireUser(application, request);
		const { noteId: note, ...page } = request.query;
		return application.inApp.inbox({ scope: scopeFor(note), ...page });
	});
	server.post<{ Querystring: { noteId?: string }; Body: { subject?: string } }>('/api/inbox/read', { schema: {
		querystring: scopeQuery, body: { type: 'object', additionalProperties: false, properties: { subject: { type: 'string', minLength: 1, maxLength: 255 } } },
	} }, async request => {
		await requireUser(application, request);
		const scope = scopeFor(request.query.noteId);
		const subject = request.body.subject;
		return { read: subject === undefined ? await application.inApp.readAll(scope) : await application.inApp.readSubject(subject, scope) };
	});
	server.post<{ Params: { id: string }; Querystring: { noteId?: string }; Body: { transition: InAppTransition } }>('/api/inbox/:id', { schema: {
		params: { type: 'object', required: ['id'], properties: { id: itemId } }, querystring: scopeQuery,
		body: { type: 'object', additionalProperties: false, required: ['transition'], properties: { transition: { enum: ['read', 'unread', 'dismiss', 'archive'] } } },
	} }, async request => {
		await requireUser(application, request);
		await application.inApp.update(request.params.id, request.body.transition, scopeFor(request.query.noteId));
		return { ok: true };
	});
	server.post<{ Body: { presentation: 'inbox' | 'toast' | 'banner'; noteId?: string } }>('/api/inbox/demo', {
		config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
		schema: { body: { type: 'object', additionalProperties: false, required: ['presentation'], properties: { presentation: { enum: ['inbox', 'toast', 'banner'] }, noteId } } },
	}, async (request, reply) => {
		const user = await requireUser(application, request);
		const { noteId: note, presentation } = request.body;
		const [receipt] = await application.inApp.send(String(user.id), {
			title: note ? 'Review your note' : 'Your report is ready',
			body: note ? 'Open the notebook to review your saved note.' : 'Your demo report has finished. This message is saved in your inbox.',
			presentation, severity: 'success', action: { label: 'View notebook', href: '/#notebook' },
			...(note ? { context: { app: 'notes' } } : {}),
		}, { scope: scopeFor(note), type: note ? 'notes.review' : 'demo.report-ready',
			...(note ? { key: `${note}:${presentation}`, subject: `note:${note}` } : {}),
		});
		return reply.code(receipt.status === 'created' ? 201 : 200).send(receipt);
	});
}
