import type { ImageVariantCacheOptions } from '../image/contracts';

/**
 * Framework media-service configuration.
 */
export interface MediaOptions {
	/** Responsive-image rendering and disposable cache configuration. */
	images?: ImageVariantCacheOptions;
	/**
	 * Unfinished uploads that arrive in parts (see `app.media.resumableUploads`). `directory`
	 * must be reachable by every web process of the app; it defaults to `db3-uploads` in the
	 * system's temporary directory. `lifetimeMs` defaults to one day.
	 */
	uploads?: { directory?: string; lifetimeMs?: number };
}
