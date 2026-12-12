import type { ZodType } from 'zod';
import type { MediaFile, MediaLibrary, MediaUploadTypeName } from '../../media';
import type { AppRouteRisk } from './AppRouteRisk';

/** Transport-neutral authenticated request passed to an app-owned route. */
export interface AppRouteContext<TService> {
	service: TService;
	/**
	 * Identity established by the host adapter; never taken from a request body. The adapter's
	 * authorize result is passed through as it is, so a host can add who called and how.
	 */
	actor: { id: string };
	/** The request body; parsed by `input.body` when the route declares it. */
	body: unknown;
	/** Named path segments; parsed by `input.params` when the route declares it. */
	params: Readonly<Record<string, string>>;
	/** The query string; parsed by `input.query` when the route declares it. */
	query: Readonly<Record<string, unknown>>;
	/** The stored file, on a route that declares `upload` with a `library`. */
	file?: MediaFile;
	/** The file's name as sent, on an upload route without a `library`, whose `body` is the file's bytes as a stream. */
	fileName?: string;
}

/**
 * A route that takes one file. The client sends the file itself as the request body with
 * `content-type: application/octet-stream` and its name, URI-encoded, in `x-file-name`. The
 * router signs the caller in, asks `library` where the file goes (refuse there to deny access),
 * then streams the body into framework media through `app.media.storeUpload`, which checks the
 * kind, the first bytes and the size. `handle` runs after with the stored file as `file`. A route
 * that keeps files elsewhere, such as in a bucket, names `accept` instead of `library` and
 * receives the bytes in `handle` (see `accept`).
 *
 * Every upload route also takes a file in parts that can resume after a dropped connection,
 * with the [tus 1.0](https://tus.io/protocols/resumable-upload) core protocol: `POST` with
 * `Upload-Length` starts it and answers its address, `PATCH` adds parts, `HEAD` says how much
 * arrived and `DELETE` cancels it. `uploadFile()` from `@db3.ai/app/media/upload-client` does this
 * in the browser. Each request signs in again; the last part stores the file and answers what
 * `handle` returns.
 */
export interface AppRouteUpload<TService = unknown> {
	/**
	 * Kinds of file accepted, such as `[...IMAGE_UPLOAD_TYPES, 'pdf']`, checked by name and first
	 * bytes; `'any'` takes every file, for a route that keeps files it never opens, such as storage.
	 */
	types: readonly MediaUploadTypeName[] | 'any';
	/** Largest file accepted, in bytes. */
	maxBytes: number;
	/** Largest file of some kinds, when it differs from `maxBytes`, such as `{ mov: 2 * 1024 ** 3 }`. */
	maxBytesByType?: Partial<Record<MediaUploadTypeName, number>>;
	/** Media library the file is stored in. Runs before the body is read; throw AppRouteError to refuse. */
	library?(context: Omit<AppRouteContext<TService>, 'file' | 'body'>): Promise<MediaLibrary>;
	/**
	 * For a route that keeps the file itself instead of in media (no `library`): runs before any
	 * bytes arrive; throw AppRouteError to refuse. `handle` then gets the whole file as a stream in
	 * `body`, its name in `fileName`, and must read it to the end. A resumable upload's parts wait on
	 * disk until the last one arrives, so `handle` runs once, for the whole file.
	 */
	accept?(context: Omit<AppRouteContext<TService>, 'file' | 'body'>): Promise<void>;
	/** Browser folder in the library; defaults to the root. */
	folderPath?: string;
}

/**
 * A route that sends one file from framework media. Its path names the file as `:file`: a file
 * item's id sends the latest version, a version's own id sends that version. The router signs
 * the caller in, asks `library` which library the file must be in (refuse there to deny access),
 * then streams the bytes with headers that keep the file from running as the app: HTML and SVG
 * run only in a sandbox with no access to the app's pages or cookies, everything else not at all.
 *
 * `?about` answers JSON instead: `{ id, name, mimeType, size, version, versions }`, versions
 * newest first, each `{ id, createdAt, conversation, run }`: the chat and run that wrote it, when
 * an agent did. `?download` asks the browser to save the file.
 */
export interface AppRouteDownload<TService = unknown> {
	/** Media library the file must be in. Throw AppRouteError to refuse. */
	library(context: Omit<AppRouteContext<TService>, 'file' | 'body'>): Promise<MediaLibrary>;
}

/**
 * What a route accepts. Each schema checks the request before `handle` runs, so a bad call is
 * refused with 400 and the reason, and the same schema becomes the route's documented input and
 * its AI tool's arguments.
 */
export interface AppRouteInput {
	params?: ZodType;
	query?: ZodType;
	body?: ZodType;
}

/** One route mounted beneath /api/apps/{appId}; authorization remains mandatory in the adapter. */
export interface AppRoute<TService = unknown> {
	method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
	path: string;
	/** HTTP success status; defaults to 200. */
	status?: number;
	/**
	 * What the route does, in one sentence. It is the route's line in the generated API reference
	 * and OpenAPI document, and its AI tool's description.
	 */
	summary?: string;
	/** How much a call can change; decides which routes AI tools may offer. See {@link AppRouteRisk}. */
	risk?: AppRouteRisk;
	/** Schemas the router checks before `handle` runs; also documented. See {@link AppRouteInput}. */
	input?: AppRouteInput;
	/**
	 * The request body carries a secret no field name gives away, such as a variable's value, so
	 * request logs show it as hidden.
	 */
	secretInput?: boolean;
	/** The route takes one uploaded file instead of a JSON body. See {@link AppRouteUpload}. */
	upload?: AppRouteUpload<TService>;
	/** The route sends one media file; it needs no `handle`. See {@link AppRouteDownload}. */
	download?: AppRouteDownload<TService>;
	/** Answers the request; every route has one except a `download` route. */
	handle?(context: AppRouteContext<TService>): unknown | Promise<unknown>;
}
