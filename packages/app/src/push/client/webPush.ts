/** `PushSubscription.toJSON()`, as the server's subscribe route receives it. */
export interface PushSubscriptionJson { endpoint?: string; keys?: Record<string, string> }

/** The small part of the browser push API used here; typed locally so server builds need no DOM types. */
interface BrowserSubscription { endpoint: string; toJSON(): PushSubscriptionJson; unsubscribe(): Promise<boolean> }
interface BrowserRegistration { getNotifications?(filter: { tag: string }): Promise<Array<{ close(): void }>>; pushManager: { getSubscription(): Promise<BrowserSubscription | null>; subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }): Promise<BrowserSubscription> } }
interface BrowserGlobals {
	navigator: { serviceWorker: { register(url: string): Promise<BrowserRegistration>; getRegistration(url: string): Promise<BrowserRegistration | undefined>; ready: Promise<unknown> } };
	Notification: { permission: 'default' | 'granted' | 'denied'; requestPermission(): Promise<'default' | 'granted' | 'denied'> };
	PushManager?: unknown;
	atob(value: string): string;
}

/** Browser globals, or null outside a browser that supports web push. */
function browser(): BrowserGlobals | null {
	const scope = globalThis as unknown as Partial<BrowserGlobals> & { navigator?: { serviceWorker?: unknown } };
	return scope.navigator?.serviceWorker && scope.PushManager && scope.Notification ? scope as BrowserGlobals : null;
}

/** Whether this browser can receive push (iOS Safari only after the site is added to the Home Screen), and whether this device is turned on. */
export type PushState = 'unsupported' | 'denied' | 'off' | 'on';

/** Where the app serves the push service worker, and how it saves or forgets a device. */
export interface WebPushOptions {
	/** Root path of the service worker, for example `/push-worker.js`. */
	serviceWorker: string;
	/** The server's `app().push.publicKey`. */
	publicKey: string;
	/** Sends `subscription.toJSON()` to the app's route that calls `app().push.subscribe()`. */
	save(subscription: PushSubscriptionJson): Promise<void>;
	/** Calls the app's route that runs `app().push.unsubscribe()`. */
	remove(endpoint: string): Promise<void>;
}

/** The current state for this device, without asking for permission. */
export async function webPushState(serviceWorker: string): Promise<PushState> {
	const web = browser();
	if (!web) return 'unsupported';
	if (web.Notification.permission === 'denied') return 'denied';
	const registration = await web.navigator.serviceWorker.getRegistration(serviceWorker);
	return await registration?.pushManager.getSubscription() ? 'on' : 'off';
}

/**
 * Asks for permission (call it from a click), subscribes this device and saves it on
 * the server. Re-saving an existing subscription is harmless.
 */
export async function enableWebPush(options: WebPushOptions): Promise<PushState> {
	const web = browser();
	if (!web) return 'unsupported';
	if (await web.Notification.requestPermission() !== 'granted') return web.Notification.permission === 'denied' ? 'denied' : 'off';
	const registration = await web.navigator.serviceWorker.register(options.serviceWorker);
	await web.navigator.serviceWorker.ready;
	const current = await registration.pushManager.getSubscription();
	const subscription = current ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlBytes(web, options.publicKey) });
	await options.save(subscription.toJSON());
	return 'on';
}

/** Stops push on this device and forgets it on the server. */
export async function disableWebPush(options: Pick<WebPushOptions, 'serviceWorker' | 'remove'>): Promise<PushState> {
	const web = browser();
	if (!web) return 'unsupported';
	const subscription = await (await web.navigator.serviceWorker.getRegistration(options.serviceWorker))?.pushManager.getSubscription();
	if (subscription) { await options.remove(subscription.endpoint); await subscription.unsubscribe(); }
	return 'off';
}

/**
 * Closes this device's open push notifications with a tag, such as the subject of an
 * in-app item the user just read, so a desktop notification doesn't outlive it. A
 * notification's click opens its page, and the page marks it read as usual.
 *
 * @returns How many were closed.
 */
export async function closePushNotifications(serviceWorker: string, tag: string): Promise<number> {
	const web = browser();
	const registration = web ? await web.navigator.serviceWorker.getRegistration(serviceWorker) : undefined;
	const open = await registration?.getNotifications?.({ tag }) ?? [];
	for (const notification of open) notification.close();
	return open.length;
}

/** Decodes the server's base64url public key for `applicationServerKey`. */
function base64UrlBytes(web: BrowserGlobals, value: string): Uint8Array<ArrayBuffer> {
	const text = web.atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
	const bytes = new Uint8Array(new ArrayBuffer(text.length));
	for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
	return bytes;
}
