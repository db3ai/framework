import type { AgentTool } from './Agent';

/**
 * One kind of thing an agent can show people by linking to it in its reply, such as a file, a
 * preview of a website or a todo list. The agent writes `[label](view:<kind>/<id>)`; the app's
 * client registers a view for the same kind that opens the link.
 *
 * A kind owns its server half only: what the agent is told about it and the tools that create
 * or change things of that kind. It never knows about chat, panels or other kinds.
 */
export interface AgentViewKind {
	/** The kind in links, such as `file`; lowercase letters, digits and hyphens. */
	kind: string;
	/** What the agent is told: what this kind shows, which ones exist and when to link one. */
	instructions(): string | Promise<string>;
	/** Tools that create, read or change things of this kind. */
	tools?(): AgentTool[];
}
