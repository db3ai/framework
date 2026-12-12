import type { AppRoute } from './AppRoute';

/** One call of an app route, as a guard sees it before the route runs. */
export interface AppRouteCall {
	/** The app that owns the route. */
	appId: string;
	route: AppRoute<any>;
	/** Who calls and how, as the host's sign-in set it, such as `{ id, via: 'mcp' }`. */
	actor: { id: string; [key: string]: unknown };
	params: Readonly<Record<string, string>>;
	query: Readonly<Record<string, unknown>>;
	/** The JSON body as sent, before input checks; absent for upload and download routes. */
	body?: unknown;
}

/**
 * A host rule checked before every app route runs, whoever calls it: a browser, a CLI key, an MCP
 * client or an AI tool. Throw `AppRouteError` to refuse the call; its message reaches the caller.
 */
export type AppRouteGuard = (call: AppRouteCall) => void | Promise<void>;
