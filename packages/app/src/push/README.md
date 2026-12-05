# Web push

`@db3.ai/app/push` provides `app().push`: notifications to a user's browsers and
phones, even with every tab closed. Each message is encrypted to the device
(RFC 8291, `aes128gcm`) and signed with VAPID (RFC 8292). The signing key is
derived from the app's security key with `app().security.derive('push.vapid')`,
so there is no extra secret; changing the app key means devices subscribe again.

Most apps send push through a [notification class](../notifications/README.md)
with `toPush()`, which also honours each user's level and can hold the push
until an in-app item stays unread.

## Setup

1. Install `PushSubscriptionRecord` with your models and migrate.
2. Serve `pushServiceWorkerSource` at a root path, such as `/push-worker.js`,
   with `Content-Type: text/javascript`.
3. Add authenticated routes: one returns `app().push.publicKey`, one calls
   `app().push.subscribe(userId, subscription, label)`, one calls
   `app().push.unsubscribe(userId, endpoint)`.
4. In the browser, from a click, call `enableWebPush()` from
   `@db3.ai/app/push/client`; `webPushState()` tells whether this device is on,
   off, denied or unsupported, and `disableWebPush()` turns it off.

```ts
import { enableWebPush } from '@db3.ai/app/push/client';
await enableWebPush({ serviceWorker: '/push-worker.js', publicKey, save: subscription => api.post('/api/push', { subscription }), remove: endpoint => api.delete('/api/push', { endpoint }) });
```

## Behaviour

- `send(userId, { title, body, href, tag }, { ttlSeconds, urgency })` posts to
  every device and returns how many accepted. Messages with the same `tag`
  replace each other on the device. Clicking focuses an open tab of the app on
  `href`, or opens one.
- `closePushNotifications(serviceWorker, tag)` from `@db3.ai/app/push/client` closes
  this device's open notifications with a tag. Notifications tag a push sent with an
  in-app item with its subject, so call it after the user reads that item in the app.
- Only endpoints on the browsers' push services are accepted (`push.hosts`,
  default FCM, Mozilla, Apple and Windows), so the server never posts to an
  address a user picked. A device the push service reports gone (404/410) is removed.
- The VAPID contact is `push.subject`, default the app's own URL. Apple requires
  a reachable `https:` or `mailto:` contact.
- iOS Safari supports push only after the site is added to the Home Screen.
