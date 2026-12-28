import type { App } from '@db3.ai/app';
import { UserIdentity } from '@db3.ai/app/auth';
import { defineWebSocket, type WebSocketOptions } from '@db3.ai/app/websocket';
import { registerWebSockets } from '@db3.ai/app/websocket/fastify';
import type { FastifyInstance } from 'fastify';
import type { StarterConfig } from '../config';
import { requireUser, sessionCookie } from '../http/session';
import { HttpError } from '../http/errors';
import { noteRealtimeEndpoint, noteSessionEndpoint, notesPublishPath, notesSessionPath } from '../http/noteRealtime';
import { RoomAccess } from '../models/RoomAccess';
import { RoomController } from './RoomController';
import { noteMachineEndpoint, notesMachinePath } from './noteMachineEndpoint';

const socketLimitNames = [
	'maxConnections', 'maxPublicConnections', 'maxPublicConnectionsPerSource', 'maxPayloadBytes',
	'maxBufferedBytes', 'maxPendingMessages', 'maxPendingSends', 'authTimeoutMs', 'heartbeatMs', 'shutdownTimeoutMs',
] as const;
type SocketLimitName = typeof socketLimitNames[number];

/** Reads the portable Notes socket budget and retains the lobby default without a custom total. */
function notesSocketLimits(): Pick<WebSocketOptions, SocketLimitName> {
	const input = process.env.DB3_NOTES_WEBSOCKET_LIMITS;
	if (!input) return { maxPublicConnections: 64 };
	const values: unknown = JSON.parse(input);
	if (!values || typeof values !== 'object' || Array.isArray(values)) {
		throw new Error('DB3_NOTES_WEBSOCKET_LIMITS requires a JSON object of integer limits.');
	}
	const limits: Pick<WebSocketOptions, SocketLimitName> = {};
	for (const [key, value] of Object.entries(values)) {
		const name = key as SocketLimitName;
		const duration = name.endsWith('Ms');
		if (!socketLimitNames.includes(name) || typeof value !== 'number' || !Number.isSafeInteger(value) ||
			value <= 0 || (duration && value > 2_147_483_647)) {
			throw new Error('Invalid Notes WebSocket limit ' + name + '.');
		}
		limits[name] = value;
	}
	if (limits.maxConnections === undefined) limits.maxPublicConnections ??= 64;
	return limits;
}

/** Composes public rooms, session-authenticated rooms, explicit grants and a private inbox channel. */
export function registerCollaboration(server: FastifyInstance, application: App, config: StarterConfig) {
	registerWebSockets(server, {
		app: application, origins: [config.origin], ...notesSocketLimits(),
		...(config.notesRealtime ? { publish: { path: notesPublishPath, token: config.notesRealtime.token } } : {}),
		resolveToken: request => server.parseCookie(request.headers.cookie ?? '')[sessionCookie] ?? null,
		endpoints: {
			'/ws/notes': noteRealtimeEndpoint(application),
			[notesSessionPath]: noteSessionEndpoint(application),
			...(config.notesMachineGrantFile ? { [notesMachinePath]: noteMachineEndpoint(config.notesMachineGrantFile) } : {}),
			'/ws/rooms/lobby': new RoomController(application, 'lobby').endpoint(),
			'/ws/rooms/members': new RoomController(application, 'members').endpoint(),
			'/ws/rooms/studio': new RoomController(application, 'studio').endpoint(),
			'/ws/inbox': defineWebSocket({
				/** Membership comes from the authenticated account, never a client channel name. */
				async open(context) {
					application.webSockets.channels.join(`inbox:${context.userId}`, context);
					await context.send({ type: 'inbox.changed' });
				},
			}),
		},
	});
	server.post<{ Body: { code: string } }>('/api/rooms/studio/join', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { body: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: { type: 'string', maxLength: 128 } } } } }, async request => {
		const user = await requireUser(application, request);
		if (request.body.code !== (process.env.DEMO_ROOM_CODE ?? 'draw-together')) throw new HttpError(403, 'Incorrect room code.');
		// Transaction invariant: Avoid simultaneous first opens creating competing access records for the same
		// personal studio room.
		// TODO(transaction-review): Only one access row is inserted; assess unique-key insert/conflict
		// handling instead of locking the user parent.
		await application.db.transaction(async () => {
			await UserIdentity.where('id', user.id).toKnex().forUpdate().first();
			const key = `studio:${user.id}`;
			if (!await RoomAccess.where('key', key).first()) await RoomAccess.create({ key }).save();
		});
		return { ok: true };
	});
}
