import type { App } from '@db3.ai/app';
import { AuthMergeError } from '@db3.ai/app/auth';
import type { FastifyInstance } from 'fastify';
import type { Knex } from 'knex';

import { forgetNoteStats } from '../models/noteStats';
import { HttpError } from './errors';
import { clearMergeCookie, readStagedSource, recentMergeAgeMs, registerMergeProof, requireMergeDestination } from './accountMergeProof';
import { sessionCookie, sessionCookieOptions } from './session';

const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i;

/** Accepts a confirmed merge from the destination cookie and a separate source bearer. */
export function registerAccountMerge(server: FastifyInstance, application: App, origin: string, googleEnabled: boolean): void {
	registerMergeProof(server, application, origin, googleEnabled);
	server.post<{ Body: { confirm: true; sourceId?: string } }>('/api/account/merge', {
		schema: {
			body: { type: 'object', required: ['confirm'], additionalProperties: false, properties: {
				confirm: { const: true }, sourceId: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
			} },
		},
	}, async (request, reply) => {
		reply.header('Cache-Control', 'no-store');
		const destination = await requireMergeDestination(application, request);
		const destinationToken = request.cookies[sessionCookie]!;
		const usesCookie = request.headers.authorization === undefined;
		const sourceToken = usesCookie ? readStagedSource(application, request) : bearer.exec(request.headers.authorization!)?.[1];
		if (!sourceToken) throw mergeProofRequired();
		const source = await application.requestContext.run(() => application.auth.authenticateToken(sourceToken));
		if (!source?.id) throw mergeProofRequired();
		if ((usesCookie || request.body.sourceId !== undefined) && request.body.sourceId !== source.id) throw new HttpError(409, 'Verify and confirm the source account again.');
		if (source.id === destination.id) throw new HttpError(400, 'Choose two different accounts.');

		try {
			await application.auth.mergeUsers(source.id, destination, {
				sessions: { sourceToken, destinationToken, maxAgeMs: recentMergeAgeMs },
				moveData: moveNotesData,
			});
		} catch (error) {
			if (error instanceof AuthMergeError) throw mergeProofRequired();
			throw error;
		}
		await Promise.all([forgetNoteStats(application, source.id), forgetNoteStats(application, destination.id!)]);
		if (usesCookie) clearMergeCookie(reply, sessionCookieOptions(origin));
		return { ok: true };
	});
}

/** Moves existing Notes resources through Auth's transaction, preserving all linked IDs. */
async function moveNotesData(transaction: Knex.Transaction, from: string, into: string): Promise<void> {
	const active = await transaction('ai_conversations').where('user_id', from)
		.whereRaw("(JSON_UNQUOTE(JSON_EXTRACT(stream_state, '$.run.status')) IN ('queued','running','waiting') OR JSON_LENGTH(JSON_EXTRACT(stream_state, '$.pending')) > 0)")
		.select('id').forUpdate().first();
	const pending = await transaction('ai_requests').where({ user_id: from, status: 'pending' }).select('id').forUpdate().first();
	if (active || pending) throw new HttpError(409, 'Finish or stop the source account’s active work before merging.');

	await transaction('notes').where('owner_id', from).update({ owner_id: into });
	await transaction('notes_workspaces').where('owner', from).update({ owner: into });
	// Attachments and media libraries are keyed to the note, so their identifiers and files stay usable.
	for (const table of ['ai_conversations', 'ai_messages', 'ai_requests', 'in_app_messages', 'notifications']) {
		await transaction(table).where('user_id', from).update({ user_id: into });
	}
	const preference = await transaction('notification_preferences').where('user_id', into).select('id').forUpdate().first();
	if (preference) await transaction('notification_preferences').where('user_id', from).delete();
	else await transaction('notification_preferences').where('user_id', from).update({ user_id: into });

	const studioKey = `studio:${into}`;
	const grant = await transaction('collaboration_access').where('key', studioKey).select('id').forUpdate().first();
	if (grant) await transaction('collaboration_access').where('key', `studio:${from}`).delete();
	else await transaction('collaboration_access').where('key', `studio:${from}`).update({ key: studioKey });
}

/** Requests fresh proof without disclosing the source account or the bearer value. */
function mergeProofRequired(): HttpError {
	return new HttpError(401, 'Sign in to both accounts again before merging.');
}
