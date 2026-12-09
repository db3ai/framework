import { UserIdentity, type UserIdentityModel } from '../../auth';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@db3.ai/app/server';
import { createGeneratedTestDatabase, type GeneratedTestDatabase } from '@db3.ai/app/db/test/db';
import { Notifications } from '../Notifications';
import { NotificationRecord } from '../NotificationRecord';
import { MailMessage, PushMessage } from '../messages';
import { InAppRecord } from '../../in-app/InAppRecord';
import { pruneNotifications } from '../pruneNotifications';
import type { Notification, NotificationLevel, NotificationOptions } from '../contracts';

let database: GeneratedTestDatabase;
let application: App;
beforeAll(async () => {
	database = await createGeneratedTestDatabase('notifications');
	application = new App({ db: database.db });
	await application.db.install(NotificationRecord, InAppRecord);
});
afterAll(async () => { try { await application?.close(); } finally { await database?.destroy(); } });
beforeEach(async () => { await NotificationRecord.query().delete(); await InAppRecord.query().delete(); });

class TestUser extends UserIdentity {}

/** Creates a persisted-looking user without requiring a database for coordinator tests. */
function user(id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'): TestUser {
	return TestUser.create({ id, name: 'Owner', email: `${id}@example.test` });
}

/** Creates a complete two-channel notification for coordinator tests. */
function notification(): Notification<TestUser> {
	return {
		type: 'report.ready',
		via: resolved => resolved.email ? ['inApp', 'mail'] : ['inApp'],
		scope: () => ({ type: 'organization', id: 'organization-1' }),
		key: () => 'report-1',
		toInApp: resolved => ({ title: `Ready for ${resolved.name}`, body: 'Open the report.', presentation: 'banner' }),
		toMail: resolved => new MailMessage({ to: String(resolved.email), subject: 'Ready', text: 'Open the report.' }),
	};
}

/** Creates a coordinator with isolated channel and identity doubles. */
function service(users: TestUser[] = [user()], level: NotificationLevel = 'everything', status: 'created' | 'existing' = 'created', options: NotificationOptions = {}, devices = true) {
	const calls: string[] = [];
	let unread = true;
	const inApp = { send: vi.fn(async (userId: string) => { calls.push(`inApp:${userId}`); return [{ userId, id: `7${userId.slice(1)}`, status }]; }), isUnread: vi.fn(async () => unread) };
	const mail = { send: vi.fn(async () => { calls.push('mail'); return { id: 'mail-1', transport: 'test', accepted: ['owner@example.test'], rejected: [] }; }) };
	const push = { send: vi.fn(async () => { calls.push('push'); return 2; }), hasDevices: vi.fn(async () => devices) };
	const queue = { dispatch: vi.fn(async (job: { data: unknown }, options: unknown) => { calls.push('held'); held.push({ data: job.data, options }); return 1; }) };
	const held: Array<{ data: unknown; options: unknown }> = [];
	const preferences = { level: vi.fn(async () => level), setLevel: vi.fn(async (_id: string, next: NotificationLevel) => next) };
	const byId = new Map(users.map(resolved => [String(resolved.id), resolved]));
	const identityModel = { find: vi.fn(async (id: string) => byId.get(id) ?? null) } as unknown as UserIdentityModel<TestUser>;
	const notifications = new Notifications({ inApp: () => inApp as never, mail: () => mail as never, push: () => push as never, queue: () => queue as never, preferences: () => preferences }, identityModel, options);

	return { calls, inApp, mail, push, queue, held, preferences, identityModel, notifications, read: () => { unread = false; } };
}

/** A notification on every channel that holds push and mail until the item stays unread. */
function loud(important: boolean): Notification<TestUser> {
	return {
		...notification(),
		type: 'chat.finished',
		via: () => ['inApp', 'push', 'mail'],
		subject: () => 'chat:1',
		important: () => important,
		holdUntilUnread: channel => channel === 'push' ? 15 : 600,
		toPush: () => new PushMessage({ title: 'Done', body: 'Your chat finished.', href: '/chats/1', urgency: 'high' }),
	};
}

describe('Notifications', () => {
	it('passes the resolved user to routing and renderers, then delivers selected channels', async () => {
		const resolved = user();
		const runtime = service([resolved]);

		const result = await runtime.notifications.send(resolved, notification());

		expect(runtime.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV', 'held']);
		expect(runtime.inApp.send).toHaveBeenCalledWith('01ARZ3NDEKTSV4RRFFQ69G5FAV', expect.objectContaining({ title: 'Ready for Owner' }), {
			scope: { type: 'organization', id: 'organization-1' },
			type: 'report.ready',
			key: 'report-1',
		});
		// With an in-app item, email goes through a follow-up that claims it on the item, at once here.
		expect(runtime.held).toEqual([{ data: { notificationId: expect.any(String), message: expect.objectContaining({ to: '01arz3ndektsv4rrffq69g5fav@example.test', idempotencyKey: expect.stringMatching(/^notification\/[a-f0-9]{64}$/) }) }, options: {} }]);
		expect(await NotificationRecord.where({ userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }).orderBy('channel').all()).toEqual([
			expect.objectContaining({ type: 'report.ready', key: 'report-1', channel: 'inApp', address: '01ARZ3NDEKTSV4RRFFQ69G5FAV', status: 'sent', content: expect.objectContaining({ title: 'Ready for Owner' }), inAppId: '71ARZ3NDEKTSV4RRFFQ69G5FAV' }),
			expect.objectContaining({ type: 'report.ready', key: 'report-1', channel: 'mail', address: '01arz3ndektsv4rrffq69g5fav@example.test', status: 'held', content: expect.objectContaining({ channel: 'mail', subject: 'Ready' }), inAppId: '71ARZ3NDEKTSV4RRFFQ69G5FAV' }),
		]);
		expect(result).toMatchObject([{ userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', inApp: { status: 'created' }, channels: { mail: 'held' } }]);
	});

	it('resolves IDs before delivery and removes duplicate recipients', async () => {
		const first = user('01ARZ3NDEKTSV4RRFFQ69G5FAV');
		const second = user('01ARZ3NDEKTSV4RRFFQ69G5FAW');
		const runtime = service([first, second]);

		const result = await runtime.notifications.send(['01ARZ3NDEKTSV4RRFFQ69G5FAV', second, '01ARZ3NDEKTSV4RRFFQ69G5FAV'], notification());

		expect(runtime.identityModel.find).toHaveBeenCalledTimes(2);
		expect(result.map(delivery => delivery.userId)).toEqual(['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01ARZ3NDEKTSV4RRFFQ69G5FAW']);
		expect(runtime.inApp.send).toHaveBeenCalledTimes(2);
		expect(runtime.queue.dispatch).toHaveBeenCalledTimes(2);
	});

	it('supports an empty audience and validates selected channel renderers', async () => {
		const runtime = service();
		const invalid: Notification<TestUser> = { type: 'notice', via: () => ['mail'] };

		expect(await runtime.notifications.send([], notification())).toEqual([]);
		await expect(runtime.notifications.send(user(), invalid)).rejects.toThrow('selected mail without a toMail() renderer');
		expect(runtime.mail.send).not.toHaveBeenCalled();
	});

	it('rejects an unresolved recipient before delivering the batch', async () => {
		const runtime = service();

		await expect(runtime.notifications.send(['01ARZ3NDEKTSV4RRFFQ69G5FAV', 'missing'], notification())).rejects.toThrow('recipient is unavailable');
		expect(runtime.inApp.send).not.toHaveBeenCalled();
		expect(runtime.mail.send).not.toHaveBeenCalled();
	});

	it('holds push and mail behind the unread in-app item, tagging the push with its subject', async () => {
		const runtime = service();

		const [delivery] = await runtime.notifications.send(user(), loud(false));

		expect(runtime.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV', 'held', 'held']);
		expect(runtime.inApp.send).toHaveBeenCalledWith('01ARZ3NDEKTSV4RRFFQ69G5FAV', expect.anything(), expect.objectContaining({ subject: 'chat:1' }));
		expect(runtime.held).toEqual([
			{ data: { notificationId: expect.any(String), message: { channel: 'push', title: 'Done', body: 'Your chat finished.', href: '/chats/1', urgency: 'high', tag: 'chat:1' } }, options: { delaySeconds: 15 } },
			{ data: { notificationId: expect.any(String), message: expect.objectContaining({ subject: 'Ready' }) }, options: { delaySeconds: 600 } },
		]);
		expect(delivery).toMatchObject({ channels: { push: 'held', mail: 'held' } });
	});

	it('keeps notifications in the app for users who chose so, and lets important ones through at the important level', async () => {
		const quiet = service([user()], 'inApp');
		await quiet.notifications.send(user(), loud(true));
		expect(quiet.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV']);

		const important = service([user()], 'important');
		await important.notifications.send(user(), loud(false));
		expect(important.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV']);
		await important.notifications.send(user(), loud(true));
		expect(important.calls.slice(1)).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV', 'held', 'held']);
	});

	it('sends at once without an in-app item, and queues a retried occurrence follow-ups again for the item to dedupe', async () => {
		const runtime = service();
		const direct = { ...loud(false), via: () => ['push', 'mail'] as const };
		expect((await runtime.notifications.send(user(), direct))[0]).toMatchObject({ inApp: null, channels: { push: { devices: 2 }, mail: { id: 'mail-1' } } });

		// A retry after a failure part way: the item exists, so its follow-ups queue again and each channel's claim sends once.
		const retry = service([user()], 'everything', 'existing');
		expect((await retry.notifications.send(user(), loud(false)))[0]).toMatchObject({ channels: { push: 'held', mail: 'held' } });
		expect(retry.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV', 'held', 'held']);
	});

	it('delivers only on the channels the app configures, per type first, and only where they reach the user', async () => {
		const chatsInApp = service([user()], 'everything', 'created', { channels: ['inApp', 'mail', 'push'], types: { 'chat.finished': ['inApp'] } });
		await chatsInApp.notifications.send(user(), loud(true));
		expect(chatsInApp.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV']);
		await chatsInApp.notifications.send(user(), notification());
		expect(chatsInApp.calls.slice(1)).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV', 'held']);
		// A channel the app turned off needs no registered driver.
		await chatsInApp.notifications.send(user(), { ...loud(false), via: () => ['inApp', 'slack'] });
		expect(chatsInApp.calls.at(-1)).toBe('inApp:01ARZ3NDEKTSV4RRFFQ69G5FAV');

		const noMail = service([user()], 'everything', 'created', { channels: ['inApp', 'push'] });
		expect((await noMail.notifications.send(user(), loud(false)))[0]).toEqual(expect.objectContaining({ channels: { push: 'held' } }));

		const noDevices = service([user()], 'everything', 'created', {}, false);
		expect((await noDevices.notifications.send(user(), loud(false)))[0]).toEqual(expect.objectContaining({ channels: { mail: 'held' } }));
		const noAddress = TestUser.create({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAW', name: 'No address', email: null });
		const unreachable = service([noAddress], 'everything', 'created', {}, false);
		expect((await unreachable.notifications.send(noAddress, loud(false)))[0]).toEqual(expect.objectContaining({ channels: {} }));
		expect(unreachable.calls).toEqual(['inApp:01ARZ3NDEKTSV4RRFFQ69G5FAW']);
	});

	it('takes app channels such as Slack like the built-in ones: config, reach, render, hold', async () => {
		const runtime = service();
		const slack = { route: vi.fn((resolved: TestUser) => resolved.name === 'Owner' ? 'U123' : null), render: vi.fn(() => ({ channel: 'slack', text: 'Chat finished' })), send: vi.fn(async () => ({ id: 'slack-ts-1' })), store: () => null };
		runtime.notifications.extend('slack', slack);
		await expect(runtime.notifications.send(user(), { ...notification(), via: () => ['sms'] })).rejects.toThrow('"sms" is not registered');
		const [held] = await runtime.notifications.send(user(), { ...notification(), via: () => ['inApp', 'slack'] });
		expect(held).toMatchObject({ channels: { slack: 'held' } });
		expect(runtime.held.at(-1)).toEqual({ data: { notificationId: expect.any(String), message: { channel: 'slack', text: 'Chat finished' } }, options: {} });
		const [direct] = await runtime.notifications.send(user(), { ...notification(), via: () => ['slack'] });
		expect(direct).toMatchObject({ inApp: null, channels: { slack: { id: 'slack-ts-1' } } });
		expect(slack.send).toHaveBeenCalledWith('U123', { channel: 'slack', text: 'Chat finished' });
		// Slack keeps its own history, so its driver stores no content; the row keeps the reference.
		expect(await NotificationRecord.where({ channel: 'slack', status: 'sent' }).first()).toMatchObject({ address: 'U123', content: null, reference: 'slack-ts-1' });
		expect(() => runtime.notifications.extend('inApp', slack)).toThrow('not a channel driver');
	});

	it('records what went where, sends a held message once and skips it once read', async () => {
		const runtime = service();
		// The held send checks the stored in-app item, so store the one the inbox double reports.
		const item = await InAppRecord.create({ id: '71ARZ3NDEKTSV4RRFFQ69G5FAV', userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', scopeType: 'account', scopeId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', type: 'chat.finished', message: { title: 'Done', body: 'Finished.' }, contentHash: '0'.repeat(64), presentation: 'inbox' }).save();
		await runtime.notifications.send(user(), loud(true));
		const [push, mail] = runtime.held.map(item => item.data as { notificationId: string; message: unknown });
		expect(await NotificationRecord.where({ type: 'chat.finished' }).all()).toEqual(expect.arrayContaining([
			expect.objectContaining({ channel: 'push', address: '01ARZ3NDEKTSV4RRFFQ69G5FAV', status: 'held', content: expect.objectContaining({ title: 'Done', tag: 'chat:1' }) }),
			expect.objectContaining({ channel: 'mail', status: 'held', content: expect.objectContaining({ subject: 'Ready' }) }),
		]));

		// A retried send finds the rows and queues them again; each still sends once.
		await runtime.notifications.send(user(), loud(true));
		expect(await NotificationRecord.query().count()).toBe(3);
		await runtime.notifications.sendHeld(push!.notificationId, push!.message);
		await runtime.notifications.sendHeld(push!.notificationId, push!.message);
		expect(runtime.push.send).toHaveBeenCalledTimes(1);
		expect(await NotificationRecord.findOrFail(push!.notificationId)).toMatchObject({ status: 'sent', sentAt: expect.any(Date) });

		// A failed send goes back to held with its error, so the job's retry sends.
		runtime.mail.send.mockRejectedValueOnce(new Error('mail provider down'));
		await expect(runtime.notifications.sendHeld(mail!.notificationId, mail!.message)).rejects.toThrow('mail provider down');
		expect(await NotificationRecord.findOrFail(mail!.notificationId)).toMatchObject({ status: 'held', error: 'mail provider down' });
		runtime.read();
		await InAppRecord.where('id', item.id).patch({ readAt: new Date() });
		await runtime.notifications.sendHeld(mail!.notificationId, mail!.message);
		expect(await NotificationRecord.findOrFail(mail!.notificationId)).toMatchObject({ status: 'skipped' });
		expect(runtime.mail.send).toHaveBeenCalledTimes(1);

		expect(await pruneNotifications(1, new Date(Date.now() + 2 * 86_400_000))).toBe(3);
	});

	it('keeps no content for types the app lists in withoutContent', async () => {
		const runtime = service([user()], 'everything', 'created', { withoutContent: ['report.ready'] });
		await runtime.notifications.send(user(), notification());
		expect((await NotificationRecord.query().all()).map(row => [row.channel, row.content])).toEqual(expect.arrayContaining([['inApp', null], ['mail', null]]));
	});
});
