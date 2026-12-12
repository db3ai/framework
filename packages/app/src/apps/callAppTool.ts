import type { Apps } from './Apps';
import type { AppTool } from './appTools';
import { AppRouteError, AppRouteNeedsApproval } from './AppRouteError';
import type { AppRouteApprovalData } from './RouteApprovals';
import { callAppRoute } from './callAppRoute';

/** Who calls a tool: the actor routes see and the path parameters fixed for them. */
export interface AppToolCaller {
	/** Passed to routes as their actor, with the tool's `reason` added for changes. */
	actor: { id: string } & Record<string, unknown>;
	/** Path parameters the caller decides, such as the organization a key belongs to or the environment an agent works in. */
	params?: Record<string, string>;
}

/**
 * A tool's answer as text an AI reads; `refused` when the route or its input check said no;
 * `approval` when the call waits for a person (see RouteApprovals).
 */
export interface AppToolAnswer { text: string; refused: boolean; approval?: AppRouteApprovalData }

const object = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

/**
 * Runs one tool from `appTools` for an AI: its route's handler, through the same input checks as
 * HTTP, inside `apps.run`, only where the route's plugin is active. Path parameters the caller fixes
 * win over the agent's arguments. `AppRouteError` messages come back as refusals the agent can read;
 * anything else is thrown. An answer longer than `maxText` characters is cut.
 */
export async function callAppTool(apps: Apps, tool: AppTool, caller: AppToolCaller, args: unknown, maxText = 200_000): Promise<AppToolAnswer> {
	const input = object(args);
	const given = new Map(Object.entries(input));
	const chosen: [string, string][] = [];
	for (const key of tool.params) {
		const value = given.get(key);
		if (typeof value !== 'string' || !value || value.length > 200 || value.includes('/')) return { text: `Give ${key} as an id.`, refused: true };
		chosen.push([key, value]);
	}
	const params: Record<string, string> = { ...Object.fromEntries(chosen), ...caller.params };
	const actor = typeof input.reason === 'string' && tool.route.method !== 'GET' ? { ...caller.actor, reason: input.reason.slice(0, 500) } : caller.actor;
	let waiting: { approval: AppRouteApprovalData; why: string } | undefined;
	try {
		const result = await apps.run(async () => {
			const service = apps.get(tool.appId);
			if (service === undefined || !await apps.plugins.allows(tool.appId, params)) throw new AppRouteError(404, 'App is unavailable.');
			// A declared body schema sees the agent's value as it is, as it would over HTTP.
			const body = tool.route.method === 'GET' ? {} : tool.route.input?.body ? input.body : object(input.body);
			const call = { appId: tool.appId, route: tool.route, actor, params, query: object(input.query) };
			try { await apps.checkRoute(call); }
			catch (error) {
				if (!(error instanceof AppRouteNeedsApproval)) throw error;
				waiting = { approval: await apps.approvals.request({ ...call, body }, error), why: error.message };
				return null;
			}
			return callAppRoute(tool.route, { service, actor, params, query: object(input.query), body });
		});
		if (waiting) return { text: `${waiting.why} Nothing has changed yet: the call waits for a person to approve it (approval ${waiting.approval.id}). Tell them what it does and why, then stop; you will hear when it is decided.`, refused: false, approval: waiting.approval };
		const text = JSON.stringify(result ?? null);
		return { text: text.length > maxText ? `${text.slice(0, maxText)}\n…cut at ${maxText} characters; narrow the query.` : text, refused: false };
	} catch (error) {
		if (error instanceof AppRouteError) return { text: error.message, refused: true };
		throw error;
	}
}
