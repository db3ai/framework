# Notifications

`@db3.ai/app/notifications` coordinates application-owned notification classes
with delivery channels, much like Laravel notifications. A notification picks
channels in `via()` and renders each one (`toInApp()`, `toMail()`, `toPush()`,
`toSlack()`…); it returns content and never performs delivery.

```ts
import { MailMessage, type Notification } from '@db3.ai/app/notifications';
import type { User } from '../models/User.js';

class ReportReadyNotification implements Notification<User> {
	readonly type = 'report.ready';

	constructor(private readonly reportId: string) {}

	via(_user: User) {
		return ['inApp', 'mail'] as const;
	}

	key(_user: User) {
		return this.reportId;
	}

	toInApp(_user: User) {
		return { title: 'Your report is ready', body: 'Open the report to review it.' };
	}

	toMail(user: User) {
		return new MailMessage({ to: user.email!, subject: 'Your report is ready', text: 'Open the app to review it.' });
	}
}

await app().notifications.send(user, new ReportReadyNotification(reportId));
await app().notifications.send(users, new ReportReadyNotification(reportId));
```

An app may add a small convenience method to its user model:

```ts
public async notify(notification: Notification<this>) {
	return app().notifications.send(this, notification);
}

await user.notify(new ReportReadyNotification(reportId));
```

The service resolves IDs through the configured auth identity model, removes
duplicate recipients, then stores in-app content before submitting email for
each user. A stable notification `key()` deduplicates inbox retries and supplies
a stable mail-provider idempotency key.

## Channels

The in-app inbox (`inApp`) is the channel with read state: unread counts, and
`app().inApp.readSubject()` when the user opens the thing. Every other channel is a
driver: `mail` and `push` are built in, and an app adds its own, such as Slack or SMS,
like Laravel's `Notification::extend`.

Each channel has its own message class, like Laravel's `MailMessage`: `toMail()` returns
`new MailMessage({ to, subject, text, html })` and `toPush()` returns
`new PushMessage({ title, body, href, tag, urgency })`. A message is plain JSON fields
plus the `channel` it belongs to, so it can wait in a queue job and be stored. An app's
channel brings its own class:

```ts
import type { ChannelMessage } from '@db3.ai/app/notifications';

export class SlackMessage implements ChannelMessage {
	readonly channel = 'slack';
	constructor(readonly text: string, readonly blocks: unknown[] = []) {}
}

app().notifications.extend('slack', {
	// Laravel's routeNotificationFor: where this channel reaches the user, or null.
	route: user => user.slackUserId ?? null,
	// The notification's message for this channel.
	render: (notification, user) => (notification as SlackNotification).toSlack(user),
	// Sends to the routed address; a held message arrives as JSON, so read its fields.
	// A result with an id is recorded as the provider reference.
	send: (slackUserId, message) => slack.postMessage(slackUserId, message),
	// What the notifications table keeps; null when Slack's own history is enough.
	store: () => null,
});
```

`mail` routes to the user's email address and `push` to users with a saved device
([web push](../push/README.md)).

## Which channels go out

For each user, `via()` is narrowed in this order:

1. **App config.** `notifications.channels` lists the channels the app delivers on
   (default: all), and `notifications.types` overrides it per notification type. Set
   them in app options or the `notifications` config:

   ```ts
   notifications: {
   	channels: ['inApp', 'mail', 'push'],
   	types: { 'ai.conversation': ['inApp'] }, // chat notices stay in the app
   }
   ```

2. **Reach.** Each driver's `route(user)` returns an address, or null.
3. **The user's level**, saved in `notification_preferences` (install
   `NotificationPreference`): `everything` (default), `important` (other channels
   only when `important()` returns true) or `inApp`. Read and change it with
   `app().notifications.level(userId)` and `setLevel(userId, level)`.

In-app items are always stored when `via()` and config include `inApp`.

## Waiting on unread

With an in-app item, every other channel goes through `NotificationFollowUpJob`
and is sent only while the item is unread. `holdUntilUnread(channel)` returns seconds
to wait first (default 0), so someone already looking at the thing is not pinged. A
`subject()` names that thing; opening it calls `app().inApp.readSubject()`.

The job claims the channel for the item in `notifications` before sending and
releases the claim on failure. A repeated `send()` with the same `key()` can
schedule another attempt for a held row. Provider acceptance and history
persistence settle separately. Without an in-app item, channels send directly.
`send()` returns, per user, the in-app acceptance and `channels`: each driver's result,
or `held`.

### Push and the inbox stay in step

A push sent with an in-app item is tagged with the item's `subject()` (else its id), and
its click opens the item's page, where the app reads the subject as usual. When the user
reads it in the app instead, close the matching desktop notification on that device:

```ts
import { closePushNotifications } from '@db3.ai/app/push/client';

await closePushNotifications('/push-worker.js', subject);
```

A held push whose item is read first is never sent. Dismissing a desktop notification
does not mark the item read.

## Notification history

Every notification sent is a row per channel in the `notifications` table (install
`NotificationRecord`), the in-app item included: user, type, key, channel, the address
it went to (email address, Slack user, phone number, or user id for `inApp` and `push`),
status (`held`, `sending`, `sent`, `failed`, `skipped` when the item was read first),
the provider's message id, any error, and the content as the channel's driver stores it
(`store(message)`, by default the whole message). Read it like any model:

```ts
import { NotificationRecord } from '@db3.ai/app/notifications';

await NotificationRecord.where({ userId, type: 'key-information' }).orderBy('id', 'desc').all();
// [{ channel: 'sms', address: '+447700900123', status: 'sent', reference: 'SM123', content: { channel: 'sms', body: '…' }, sentAt, … }]
```

List a type in `withoutContent` to keep the history metadata and omit
its message. A held delivery's job record still holds the rendered message.

```ts
notifications: { withoutContent: ['account.code'] }
```

Send one message to one user on one channel, without a notification class, like a
model; it skips `via()` and the user's level, for key information they must get:

```ts
const sent = await NotificationRecord.compose({ user, type: 'key-information', message: new SmsMessage('Your plan changes on 1 January.') }).send();
sent.status; // 'sent', with address and reference recorded; a failed send throws and the row says 'failed'
```

Rows are kept until you prune them: schedule `pruneNotifications(days)` like
`pruneJobRuns`. Held rows still waiting are never pruned.

## Error reporting

Use `app().log.error({ err: error }, 'Operation failed')` for operational errors.
Logging owns configurable email and other transports; application notifications
remain recipient-facing messages. See [logging](../logging/README.md).
