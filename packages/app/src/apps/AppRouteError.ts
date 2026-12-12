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

/**
 * Thrown by a guard when a call may go ahead only once a person approves it, such as an AI
 * changing production. The router keeps the call as an approval and answers 202 with it (an AI
 * tool gets its id to wait on); approving runs the same call as the person. Calls that carry a
 * file or a secret can't wait, so they are refused with this message instead.
 */
export class AppRouteNeedsApproval extends AppRouteError {
	/**
	 * @param message - Why a person is needed, shown to the caller and on the approval.
	 * @param scope - Who may see and decide it, such as the organization the call belongs to.
	 */
	constructor(message: string, readonly scope: string) {
		super(403, message, { code: 'needs_approval' });
		this.name = 'AppRouteNeedsApproval';
	}
}
