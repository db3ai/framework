import type { App } from '@db3.ai/app';
import type { FastifyInstance } from 'fastify';
import { Note } from '../models/Note';
import { requireUser } from './session';

const maximumLimit = 100;
const filters = ['limit', 'offset', 'from', 'before'] as const;

/** Registers the authenticated listing and validates the optional page before accessing the database. */
export function registerNoteListing(server: FastifyInstance, application: App): void {
	server.get('/api/notes', async (request, reply) => {
		const user = await requireUser(application, request);
		const parameters = new URL(request.url, 'http://notes.invalid').searchParams;
		const page = parseFilters(parameters);
		if (!page) return reply.code(400).send({ message: 'Check the Notes list filters.' });
		return listOwnedNotes(user.id!, page);
	});
}

/** Reads one page of the caller's notes and counts the same date scope when filters are supplied. */
async function listOwnedNotes(owner: string, page: NonNullable<ReturnType<typeof parseFilters>>) {
	const query = Note.where('owner', owner);
	if (page.from) query.where('createdAt', '>=', page.from);
	if (page.before) query.where('createdAt', '<', page.before);
	query.orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(page.limit).offset(page.offset);

	const total = page.filtered ? await query.count() : undefined;
	const notes = (await query.all()).map(note => note.toJSON());
	return total === undefined ? { notes } : { notes, total };
}

/** Parses the recognized filters and rejects repeated or invalid options. */
function parseFilters(parameters: URLSearchParams) {
	if (filters.some(name => parameters.getAll(name).length > 1)) return null;
	const limit = count(parameters.get('limit'), maximumLimit, maximumLimit);
	const offset = count(parameters.get('offset'), Number.MAX_SAFE_INTEGER, 0);
	const from = utcDay(parameters.get('from'));
	const before = utcDay(parameters.get('before'));
	if (limit === null || offset === null || from === null || before === null) return null;
	return { limit, offset, from, before, filtered: filters.some(name => parameters.has(name)) };
}

/** Parses a bounded, nonnegative decimal query value. */
function count(value: string | null, maximum: number, fallback: number): number | null {
	if (value === null) return fallback;
	const result = Number(value);
	if (!value || /[^0-9]/.test(value) || !Number.isSafeInteger(result) || result > maximum) return null;
	return result;
}

/** Converts a real calendar day to an unambiguous UTC boundary. */
function utcDay(value: string | null): Date | null | undefined {
	if (value === null) return undefined;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
	const date = new Date(value + 'T00:00:00Z');
	if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
	return date;
}
