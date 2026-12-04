/** What a device shows for one push notification. */
export interface PushMessage {
	title: string;
	body: string;
	/** Root-relative page opened when the notification is clicked. */
	href?: string;
	/** Notifications with the same tag replace each other on the device. */
	tag?: string;
}

/** Delivery hints for push services. */
export interface PushSendOptions {
	/** Seconds the push service keeps the message for an offline device; default one day. */
	ttlSeconds?: number;
	/** `high` wakes a sleeping phone at once; default `normal`. */
	urgency?: 'normal' | 'high';
}

/** The browser's `PushSubscription.toJSON()` shape. */
export interface PushSubscriptionInput {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

/** One device that receives a user's push notifications. */
export interface PushDevice {
	id: string;
	label: string | null;
	createdAt: string;
	lastUsedAt: string | null;
}
