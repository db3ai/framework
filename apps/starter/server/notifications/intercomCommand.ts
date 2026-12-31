import { defineCommand } from '@db3.ai/app/cli';
import { app } from '@db3.ai/app/server';
import { z } from 'zod';
import { NotesIdentity } from '../models/NotesIdentity.js';

const inputSchema = z.discriminatedUnion('mode', [
	z.object({
		mode: z.literal('event'), userId: z.string().min(1), eventName: z.string(),
		metadata: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
	}),
	z.object({
		mode: z.literal('message'), userId: z.string().min(1),
		message: z.object({ title: z.string(), body: z.string(), action: z.object({ label: z.string(), href: z.string() }).optional() }),
	}),
]);

/** Reads one notification from the trusted operator's stdin with the Notes input budget. */
async function readNotification(): Promise<z.infer<typeof inputSchema>> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of process.stdin) {
		const buffer = Buffer.from(chunk);
		bytes += buffer.length;
		if (bytes > 96 * 1024) throw new Error('Provide one Intercom notification JSON object within 96 KiB.');
		chunks.push(buffer);
	}
	try {
		return inputSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
	} catch {
		throw new Error('Choose one saved user and provide valid Intercom test content.');
	}
}

/** Restricts the optional operator-supplied destination to the configured Notes origin. */
function checkAction(href: string, origin: string): void {
	const invalid = 'Use an absolute link to this Notes application.';
	let url: URL;
	try { url = new URL(href); } catch { throw new Error(invalid); }
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== new URL(origin).origin) {
		throw new Error(invalid);
	}
}

/** Submits an explicit operator notification using the optional installed provider package. */
export const intercomCommand = defineCommand({
	name: 'notes:intercom', description: 'Submit one Intercom event or message from JSON on stdin.',
	/** Prints the acceptance as a single JSON receipt for operators and scripts. */
	formatResult(result) { return JSON.stringify(result); },
	/** Resolves a saved Notes account before sending provider data. */
	async handle() {
		const input = await readNotification();
		const application = app();
		const recipient = await NotesIdentity.findByPk(input.userId, application.db.knex);
		if (!recipient) throw new Error('The selected Notes user does not exist.');
		const accessToken = process.env.INTERCOM_ACCESS_TOKEN;
		const adminId = process.env.INTERCOM_ADMIN_ID;
		if (!accessToken || input.mode === 'message' && !adminId) throw new Error('Intercom delivery is not configured for this test.');
		if (input.mode === 'message' && input.message.action) checkAction(input.message.action.href, application.url.to('/'));
		const timeoutInput = process.env.INTERCOM_TIMEOUT_MS;
		const timeoutMs = timeoutInput === undefined ? undefined : /^\d+$/.test(timeoutInput) ? Number(timeoutInput) : NaN;
		const adapterName = '@db3.ai/notifications-intercom';
		const { IntercomNotifications, IntercomDeliveryError } = await import(adapterName).catch(error => {
			if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new Error('Install @db3.ai/notifications-intercom to send from Notes.');
			throw error;
		});
		const notifications = new IntercomNotifications({ accessToken, adminId, timeoutMs });
		try {
			if (input.mode === 'event') {
				await notifications.send(recipient.id, input.eventName, input.metadata);
				return { status: 'accepted', mode: 'event' };
			}
			const result = await notifications.sendMessage(recipient.id, input.message);
			return { status: 'accepted', mode: 'message', id: result.id };
		} catch (error) {
			if (error instanceof Error && error instanceof IntercomDeliveryError) throw new Error(error.message);
			throw new Error('Intercom could not accept the test.');
		}
	},
});
