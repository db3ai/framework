# Notifications

`@db3.ai/app/notifications` coordinates application-owned notification classes
with delivery channels, much like Laravel notifications. A notification picks
channels in `via()` and renders each one (`toInApp()`, `toMail()`, `toPush()`,
`toSlack()`…); it returns content and never performs delivery.

```ts
import type { Notification } from '@db3.ai/app/notifications';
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
		return { to: user.email!, subject: 'Your report is ready', text: 'Open the app to review it.' };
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
like Laravel's `Notification::extend`:

```ts
app().notifications.extend('slack', {
	// Laravel's routeNotificationFor: can this channel reach the user?
	reachable: user => Boolean(user.slackUserId),
	// The notification's message for this channel; plain JSON so a held send can wait in a job.
	render: (notification, user) => (notification as SlackNotification).toSlack(user),
	send: (userId, message) => slack.postMessage(userId, message),
});
```

`mail` reaches users with an email address and `push` users with a saved device
([web push](../push/README.md)). `toPush()` returns `{ title, body, href, tag, urgency }`.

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

2. **Reach.** Each driver's `reachable(user)`.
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

The job claims the channel for the item in `notification_deliveries` (install
`NotificationDeliveryRecord`) before sending and gives the claim back if the send
fails, so a retried `send()` with the same `key()` sends only what is missing,
never twice. Without an in-app item, channels send directly. `send()` returns, per
user, the in-app acceptance and `channels`: each driver's result, or `held`.

## Error reporting

Use `app().log.error({ err: error }, 'Operation failed')` for operational errors.
Logging owns configurable email and other transports; application notifications
remain recipient-facing messages. See [logging](../logging/README.md).
