import type { MailMessage as MailContent } from '../mail';
import type { PushMessage as PushContent, PushSendOptions } from '../push/contracts';
import type { ChannelMessage } from './contracts';

/** An email: `to`, `subject`, `text` and optional `html`, as `app().mail.send()` takes it. */
export interface MailMessage extends MailContent {}
export class MailMessage implements ChannelMessage {
	readonly channel = 'mail';

	constructor(content: MailContent) {
		Object.assign(this, content);
	}
}

/**
 * A web push to every device the user turned on: `title`, `body`, `href`, `tag`, `urgency`,
 * `ttlSeconds`. Sent with an in-app item, its tag defaults to the item's subject, so reading
 * the item can close it (`closePushNotifications`).
 */
export interface PushMessage extends PushContent, PushSendOptions {}
export class PushMessage implements ChannelMessage {
	readonly channel = 'push';

	constructor(content: PushContent & PushSendOptions) {
		Object.assign(this, content);
	}
}
