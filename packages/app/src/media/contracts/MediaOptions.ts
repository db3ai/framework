import type { ImageVariantCacheOptions } from '../image/contracts';

/**
 * Framework media-service configuration.
 */
export interface MediaOptions {
	/** Responsive-image rendering and disposable cache configuration. */
	images?: ImageVariantCacheOptions;

	/** Storage and retention for resumable uploads shared by the app's web processes. */
	uploads?: {
		/** Private shared directory. Defaults to db3-uploads in the system temporary directory. */
		directory?: string;
		/** Session receipt lifetime in milliseconds. Defaults to one day. */
		lifetimeMs?: number;
	};
}
