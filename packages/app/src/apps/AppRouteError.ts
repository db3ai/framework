/** Deliberately public HTTP failure from an app route. Other errors remain private to server logs. */
export class AppRouteError extends Error {
	/** A stable machine-readable reason sent beside the message, such as `billing_required`, so a client can answer it the same way on every screen. */
	readonly code?: string;

	/** Creates a safe client-facing error; use only for expected validation and access failures. */
	constructor(readonly statusCode: 400 | 401 | 402 | 403 | 404 | 409 | 503, message: string, options: { code?: string } = {}) {
		super(message);
		if (options.code) this.code = options.code;
		this.name = 'AppRouteError';
	}
}
