import type { FastifyInstance } from 'fastify';
import type { App } from '@db3.ai/app';
import type { UserIdentity } from '@db3.ai/app/auth';
import { MailMessage, NotificationRecord, PushMessage, type Notification, type NotificationLevel } from '@db3.ai/app/notifications';
import { Note } from '../models/Note';
import { requireUser } from './session';

export const notificationType = 'notes.review-follow-up';
const route = '/api/notifications';
const subject = 'Review your note';
const text = 'Open Notes to review the saved note.';
const levels = ['everything', 'important', 'inApp'] as const;
const noteIdentifier = { type: 'string', pattern: '^[0-7][0-9A-HJKMNP-TV-Z]{25}$' };
type DeliveryChannels = { mail: boolean; push: boolean };

/** Produces a fixed note-owned notice with a stable occurrence key and optional important delivery. */
function review(noteId: string, important: boolean, channels: DeliveryChannels): Notification<UserIdentity> {
	return {
		type: notificationType,
		via: () => ['inApp', ...(channels.mail ? ['mail' as const] : []), ...(channels.push ? ['push' as const] : [])],
		scope: () => ({ type: 'note', id: noteId }),
		subject: () => 'note:' + noteId,
		key: () => noteId,
		important: () => important,
		toInApp: () => ({ title: subject, body: text, presentation: 'inbox', context: { app: 'notes' } }),
		toMail: user => new MailMessage({ to: String(user.email), subject, text }),
		toPush: () => new PushMessage({ title: subject, body: text, href: '/' }),
	};
}

/** Exposes preference and status for the signed-in recipient, plus a bounded self-addressed Notes demo. */
export function registerNotificationDemo(server: FastifyInstance, application: App, channels: DeliveryChannels): void {
	server.get(route, async request => {
		const user = await requireUser(application, request);
		const userId = String(user.id);
		const history = await NotificationRecord.where({ userId, type: notificationType }).orderBy('id', 'desc').limit(100).all();
		return {
			level: await application.notifications.level(userId),
			records: history.map(({ id, channel, status, inAppId, reference }) => ({ id, channel, status, inAppId, reference })),
		};
	});
	server.put<{ Body: { level: NotificationLevel } }>(route + '/preference', {
		schema: { body: { type: 'object', additionalProperties: false, required: ['level'], properties: { level: { enum: levels } } } },
	}, async request => {
		const user = await requireUser(application, request);
		return { level: await application.notifications.setLevel(String(user.id), request.body.level) };
	});
	server.post<{ Body: { noteId: string; important?: boolean } }>(route + '/demo', {
		config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
		schema: { body: { type: 'object', additionalProperties: false, required: ['noteId'], properties: {
			noteId: noteIdentifier, important: { type: 'boolean' },
		} } },
	}, async (request, reply) => {
		const user = await requireUser(application, request);
		const [delivery] = await application.notifications.send(user, review(request.body.noteId, request.body.important ?? false, channels));
		return reply.code(202).send(delivery);
	});
	if (!channels.mail) return;
	server.post<{ Body: { noteId: string } }>(route + '/direct', {
		config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
		schema: { body: { type: 'object', additionalProperties: false, required: ['noteId'], properties: { noteId: noteIdentifier } } },
	}, async (request, reply) => {
		const user = await requireUser(application, request);
		const { noteId } = request.body;
		const note = await Note.where({ id: noteId, owner: String(user.id) }).first();
		if (!note) return reply.code(403).send({ message: 'Notification scope is unavailable.' });
		const record = NotificationRecord.compose({
			user, type: notificationType, key: 'direct:' + noteId,
			message: new MailMessage({ to: String(user.email), subject, text, idempotencyKey: 'notes/direct/' + noteId }),
		});
		try {
			await record.send();
		} catch (failure) {
			if (record.status === 'failed') return reply.code(502).send({ message: 'Notification delivery failed.' });
			throw failure;
		}
		return reply.code(201).send({ id: record.id, status: record.status, reference: record.reference });
	});
}
