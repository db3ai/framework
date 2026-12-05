import type { InAppMessage, InAppScope } from '../../in-app';
import type { MailMessage } from '../../mail';
import type { PushMessage, PushSendOptions } from '../../push/contracts';

/** Framework delivery channels supported by notification classes. */
export type NotificationChannel = 'inApp' | 'mail' | 'push';

/**
 * Which channels the app delivers on, from app options or `notifications` config. A
 * notification's `via()` is narrowed to these, then to the channels that can reach the
 * user (mail needs an address, push a saved device), then by the user's level. The
 * in-app inbox is the channel with read state; held push and email wait on it.
 */
export interface NotificationOptions {
	/** Channels this app delivers on; omit for all of them. */
	channels?: readonly NotificationChannel[];
	/** Channels per notification type, such as `{ 'ai.conversation': ['inApp'] }`; wins over `channels`. */
	types?: Readonly<Record<string, readonly NotificationChannel[]>>;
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
	 * Renders email content when `via()` selects `mail`.
	 *
	 * @param user - Persisted recipient receiving this occurrence.
	 * @returns Provider-neutral mail content ready for the configured transport.
	 */
	toMail?(user: TUser): MailMessage;

	/**
	 * Renders a web push message when `via()` selects `push`. It reaches every device
	 * the user turned push on for.
	 */
	toPush?(user: TUser): PushMessage & PushSendOptions;

	/**
	 * Whether this occurrence is important enough for users who chose the `important`
	 * level: urgent, or waiting on them. Defaults to false.
	 */
	important?(user: TUser): boolean;

	/**
	 * Seconds to hold `push` or `mail` back. It is sent only if the in-app item is
	 * still unread by then, so someone already looking at the thing is not pinged.
	 * Needs `inApp` in `via()`. Defaults to 0 (send at once).
	 */
	holdUntilUnread?(channel: 'push' | 'mail', user: TUser): number;
}

/** User model or stable ID accepted by notification delivery. */
export type NotificationRecipient<TUser extends NotificationUser> = TUser | string;
