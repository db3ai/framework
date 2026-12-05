/** App-wide web push settings; the signing key comes from the app's security key. */
export interface PushOptions {
	/**
	 * Contact the push services may use about this sender: a `mailto:` or `https:` URL.
	 * Apple requires one. Defaults to the app's own URL (`app().url`).
	 */
	subject?: string;
	/**
	 * Push service hosts the server may send to. A browser chooses its push service,
	 * so a subscription naming any other host is refused. Defaults to the hosts of
	 * Chrome/Edge (FCM), Firefox (Mozilla), Safari (Apple) and Windows (WNS).
	 */
	hosts?: readonly string[];
}
