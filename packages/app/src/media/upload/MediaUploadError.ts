/**
 * An uploaded file was refused: its type is not allowed, its bytes do not match its name,
 * it is too large or it could not be read. The message is safe to show the person who sent it,
 * so an HTTP adapter answers with 400 and the message.
 */
export class MediaUploadError extends Error {
	/**
	 * @param message - What was wrong, written for the person uploading.
	 * @param options - Standard error options, such as the decoder failure as `cause`.
	 */
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'MediaUploadError';
	}
}
