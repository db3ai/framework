import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { defineWebSocket, type WebSocketPrincipal } from '@db3.ai/app/websocket';
import { Note } from '../models/Note';

/** Optional endpoint for an independent service client with a scoped Notes grant. */
export const notesMachinePath = '/ws/notes/machine';
const ownerIdentifier = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const grantLimit = 4096;

interface NotesMachinePrincipal extends WebSocketPrincipal {
	ownerId: string;
	enabled: boolean;
}

/** Mounts the read-only count command with current service identity and account scope. */
export function noteMachineEndpoint(grantFile: string) {
	return defineWebSocket<string, NotesMachinePrincipal>({
		auth: 'token',
		/** Reads only the explicitly configured machine grant and verifies the submitted bearer. */
		authenticate: token => authenticateGrant(grantFile, token),
		/** Allows the current grant to be suspended independently of token validity. */
		authorize: ({ principal }) => principal.enabled,
		/** Acknowledges the verified machine identity without disclosing the grant. */
		async open({ principal, send }) {
			await send({ type: 'machine.ready', principalId: principal.id });
		},
		parse: parseCountRequest,
		/** Queries only the granted account and confirms scope again before any count leaves. */
		async message({ principal, send }, ownerId) {
			if (principal.ownerId !== ownerId) {
				await send({ type: 'notes.denied' });
				return;
			}
			const count = await Note.where('owner', ownerId).count();
			await send({ type: 'notes.count', ownerId, count }, fresh => fresh.principal.ownerId === ownerId);
		},
	});
}

/** Verifies a bounded grant with a fixed-size digest comparison and returns claims without the digest. */
async function authenticateGrant(path: string, token: string): Promise<NotesMachinePrincipal | null> {
	let text: string;
	try {
		const chunks: Buffer[] = [];
		for await (const chunk of createReadStream(path, { end: grantLimit })) chunks.push(chunk);
		const buffer = Buffer.concat(chunks);
		if (buffer.length > grantLimit) return null;
		text = buffer.toString('utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw new Error('Notes machine grant unavailable.');
	}
	let grant: { id?: unknown; ownerId?: unknown; tokenHash?: unknown; enabled?: unknown } | null;
	try { grant = JSON.parse(text); } catch { return null; }
	if (!grant || typeof grant.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(grant.id) ||
		typeof grant.ownerId !== 'string' || !ownerIdentifier.test(grant.ownerId) ||
		typeof grant.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(grant.tokenHash) ||
		typeof grant.enabled !== 'boolean') return null;
	const supplied = createHash('sha256').update(token).digest();
	if (!timingSafeEqual(supplied, Buffer.from(grant.tokenHash, 'hex'))) return null;
	return { id: grant.id, ownerId: grant.ownerId, enabled: grant.enabled };
}

/** Accepts only one account-scoped machine command. */
function parseCountRequest(value: unknown): string {
	if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
		!('type' in value) || value.type !== 'notes.count' || !('ownerId' in value) ||
		typeof value.ownerId !== 'string' || !ownerIdentifier.test(value.ownerId)) {
		throw new Error('Invalid Notes machine command.');
	}
	return value.ownerId;
}
