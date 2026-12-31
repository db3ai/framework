import type { App } from '@db3.ai/app';
import { createSsrRenderContext, renderSsrDocument, SSR_APP_MARKER, SSR_HEAD_MARKER } from '@db3.ai/app/ssr';
import { escapeHtml } from '@db3.ai/pure/strings';
import { isUlid } from '@db3.ai/pure/ulid';
import type { FastifyInstance } from 'fastify';
import { Note } from '../models/Note';
import { sessionUser } from './session';

const document = `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	${SSR_HEAD_MARKER}
	<style>main{max-width:42rem;margin:2rem auto;padding:0 1rem;font:1rem/1.6 system-ui}h1,p{overflow-wrap:anywhere}.note-body{white-space:pre-wrap}</style>
</head>
<body>${SSR_APP_MARKER}</body>
</html>`;

/** Serves a read-only Notes document from live, owner-scoped data on each request. */
export function registerNotePage(server: FastifyInstance, application: App): void {
	server.get<{ Params: { id: string } }>('/notes/:id/view', async (request, reply) => {
		reply.headers({
			'cache-control': 'private, no-store',
			'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
			'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
		});
		const context = createSsrRenderContext({ method: request.method, url: request.url, headers: request.headers });
		const user = await sessionUser(application, request);
		const { id } = request.params;
		const note = user && isUlid(id) && id === id.toUpperCase()
			? await Note.where({ id, owner: user.id }).first() : null;
		context.status = note ? 200 : user ? 404 : 401;
		const title = note ? note.title ?? 'Untitled note' : user ? 'Note not found' : 'Sign in to view this note';
		context.head.title = title;
		context.head.meta.push({ name: 'robots', content: 'noindex, nofollow' });
		const body = note ? `<p class="note-body">${escapeHtml(note.body ?? '')}</p>` : '';
		const appHtml = `<main><a href="/notes/assistant.html">Notes assistant</a><h1>${escapeHtml(title)}</h1>${body}</main>`;
		return reply.code(context.status).type('text/html; charset=utf-8').send(renderSsrDocument(document, context, { appHtml }));
	});
}
