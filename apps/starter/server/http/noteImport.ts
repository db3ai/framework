import type { App } from '@db3.ai/app';
import { BlockedUrlError, guardedFetch, readResponseBytes } from '@db3.ai/app/network';
import type { FastifyInstance } from 'fastify';
import { createOwnedNote } from './createOwnedNote';
import { requireUser } from './session';

const maximumBytes = 20_000;
const errors = {
	input: [400, 'invalid_link', 'Enter a link and a note title.'],
	destination: [400, 'link_destination', 'The link or redirect is outside the allowed destination policy.'],
	size: [413, 'link_too_large', 'The source text exceeds the note size limit.'],
	type: [415, 'link_type', 'The source must return plain text.'],
	text: [422, 'link_text', 'The source must contain nonempty UTF-8 text.'],
	timeout: [504, 'link_timeout', 'The source did not respond in time.'],
	unavailable: [502, 'link_unavailable', 'The source could not be read.'],
} as const;
type ImportError = keyof typeof errors;

/** Registers a signed-in import that creates a note only after a complete bounded read. */
export function registerNoteImport(server: FastifyInstance, application: App, allowedOrigin?: string): void {
	const allowPrivate = allowedOrigin !== undefined && ['127.0.0.1', '[::1]'].includes(new URL(allowedOrigin).hostname);
	server.post('/api/notes/import', { bodyLimit: 8_192 }, async (request, reply) => {
		const user = await requireUser(application, request);
		/** Sends a stable failure without displaying URL or transport details. */
		const fail = (error: ImportError) => {
			const [status, code, message] = errors[error];
			return reply.code(status).send({ code, message });
		};
		const input = request.body as Record<string, unknown> | null;
		if (!input || typeof input.url !== 'string' || typeof input.title !== 'string' ||
			Object.keys(input).some(key => key !== 'title' && key !== 'url')) return fail('input');
		const title = input.title.trim();
		const url = input.url.trim();
		if (!title || title.length > 120 || !url || Buffer.byteLength(url) > 2048) return fail('input');

		const closed = new AbortController();
		const timeout = AbortSignal.timeout(5_000);
		/** Stops the upstream transfer when the HTTP client disconnects. */
		const disconnect = () => closed.abort();
		reply.raw.once('close', disconnect);
		let source: Response | undefined;
		let finalUrl: string;
		let body: string;
		try {
			const fetched = await guardedFetch(url, {
				allowPrivate, allowedOrigin,
				init: { headers: { accept: 'text/plain' }, signal: AbortSignal.any([timeout, closed.signal]) },
			});
			source = fetched.response;
			finalUrl = fetched.finalUrl;
			if (!source.ok) return fail('unavailable');
			if (source.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'text/plain') return fail('type');
			const bytes = await readResponseBytes(source, maximumBytes);
			try { body = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim(); }
			catch { return fail('text'); }
			if (!body) return fail('text');
		} catch (error) {
			if (error instanceof BlockedUrlError) return fail('destination');
			if (error instanceof RangeError) return fail('size');
			if (timeout.aborted) return fail('timeout');
			return fail('unavailable');
		} finally {
			reply.raw.removeListener('close', disconnect);
			await source?.body?.cancel().catch(() => undefined);
		}
		const note = await createOwnedNote(application, user.id!, { title, body });
		return reply.code(201).send({ note: note.toJSON(), sourceUrl: finalUrl });
	});
}
