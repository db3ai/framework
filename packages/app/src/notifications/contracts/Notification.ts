import type { InAppMessage, InAppScope } from '../../in-app';
import type { MailMessage, PushMessage } from '../messages';

/**
 * A message for one channel, like Laravel's `MailMessage` or `SlackMessage`. Its fields
 * are plain JSON that only its channel's driver understands; `channel` names that driver.
 * An app's own channel defines its own class, such as `SlackMessage`.
 */
export interface ChannelMessage {
	readonly channel: string;
}

/** What a driver knows about the notification beyond the user when it renders. */
export interface NotificationRenderContext {
	/** The in-app item sent alongside, if any; push uses its subject or id as the tag. */
	inApp: { id: string; subject: string | null } | null;
}

/**
 * A delivery channel name: the in-app inbox, the built-in `mail` and `push`, or one an
 * app registers with `app().notifications.extend(name, driver)`, such as `slack` or `sms`.
 */
export type NotificationChannel = 'inApp' | 'mail' | 'push' | (string & {});

/**
 * A way to reach users outside the app (Laravel's channel classes). Register one with
 * `app().notifications.extend(name, driver)`; notifications pick it in `via()`.
 */
export interface NotificationChannelDriver<TUser extends NotificationUser = NotificationUser, TMessage extends ChannelMessage = ChannelMessage> {
	/**
	 * Where this channel reaches the user, such as an email address, a Slack user or a
	 * phone number, or null when it can't (Laravel's `routeNotificationFor`). It is
	 * recorded with each notification sent.
	 */
	route(user: TUser): string | null | Promise<string | null>;
	/** The notification's message for this channel, such as `notification.toSlack(user)`. */
	render(notification: Notification<TUser>, user: TUser, context: NotificationRenderContext): TMessage;
	/**
	 * Sends one message to the routed address. A held message arrives as its JSON, with
	 * the same fields, so read fields rather than call methods. A result with an `id` is
	 * recorded as the provider reference.
	 */
	send(address: string, message: TMessage): Promise<unknown>;
	/** What of the message to keep in the `notifications` table; null keeps nothing (the provider has its own history). Default: all of it. */
	store?(message: TMessage): unknown;
}

/**
 * Which channels the app delivers on, from app options or `notifications` config. A
 * notification's `via()` is narrowed to these, then to the channels that can reach the
 * user (each channel driver's `route`), then by the user's level. The in-app inbox
 * is the channel with read state; every other channel waits on it.
 */
export interface NotificationOptions {
	/** Channels this app delivers on; omit for all of them. */
	channels?: readonly NotificationChannel[];
	/** Channels per notification type, such as `{ 'ai.conversation': ['inApp'] }`; wins over `channels`. */
	types?: Readonly<Record<string, readonly NotificationChannel[]>>;
	/** Notification types whose content is never stored, such as one-time codes; their rows keep only address and status. */
	withoutContent?: readonly string[];
}

/**
 * How loudly a user wants to be told about things outside the app. `everything` lets
 * every push and email through, `important` only those a notification marks important
 * (urgent, or waiting on the user), `inApp` keeps everything in the app's inbox.
 */
export type NotificationLevel = 'everything' | 'important' | 'inApp';

/** Minimum persisted identity accepted by the notification service. */
export interface NotificationUser {
	/** Stable application identity used for delivery ownership and deduplication. */
	id: string | null;
}

/**
 * Application-owned notification content and routing policy.
 *
 * Channel renderers return data only. They must not persist messages, contact
 * providers or depend on an active HTTP request.
 */
export interface Notification<TUser extends NotificationUser = NotificationUser> {
	/** Stable application-owned type used for inbox filtering and deduplication. */
	readonly type: string;

	/**
	 * Selects delivery channels for one resolved user.
	 *
	 * @param user - Persisted recipient, available for future preference checks.
	 * @returns Distinct supported channels to deliver.
	 */
	via(user: TUser): readonly NotificationChannel[];

	/**
	 * Resolves recipient scope for authorization and inbox queries.
	 *
	 * @param user - Persisted recipient receiving this occurrence.
	 * @returns Account scope by default, or an application-owned scope.
	 */
	scope?(user: TUser): InAppScope;

	/**
	 * Returns a stable business identity used to deduplicate retries.
	 *
	 * @param user - Persisted recipient receiving this occurrence.
	 * @returns Application-owned occurrence key, or undefined for no deduplication.
	 */
	key?(user: TUser): string | undefined;

	/**
	 * The thing this notification is about, such as `ai.conversation:01J…`. The in-app
	 * item carries it, so opening that thing can mark it read with `inApp.readSubject()`.
	 */
	subject?(user: TUser): string | undefined;

	/**
	 * Renders durable in-app content when `via()` selects `inApp`.
	 *
	 * @param user - Persisted recipient receiving this occurrence.
	 * @returns Validated content stored in the recipient's inbox.
	 */
	toInApp?(user: TUser): InAppMessage;

	/**
	 * Renders the email when `via()` selects `mail`: `new MailMessage({ to, subject, text })`.
	 *
	 * @param user - Persisted recipient receiving this occurrence.
	 */
	toMail?(user: TUser): MailMessage;

	/**
	 * Renders a web push when `via()` selects `push`: `new PushMessage({ title, body, href })`.
	 * It reaches every device the user turned push on for; its tag defaults to `subject()`.
	 */
	toPush?(user: TUser): PushMessage;

	/**
	 * Whether this occurrence is important enough for users who chose the `important`
	 * level: urgent, or waiting on them. Defaults to false.
	 */
	important?(user: TUser): boolean;

	/**
	 * Seconds to hold a channel other than `inApp` back. It is sent only if the in-app
	 * item is still unread by then, so someone already looking at the thing is not
	 * pinged. Needs `inApp` in `via()`. Defaults to 0 (send at once, still only while unread).
	 */
	holdUntilUnread?(channel: NotificationChannel, user: TUser): number;
}

/** User model or stable ID accepted by notification delivery. */
export type NotificationRecipient<TUser extends NotificationUser> = TUser | string;
