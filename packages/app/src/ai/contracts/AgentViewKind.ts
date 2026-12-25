import type { AgentTool } from './Agent';
import type { AiMessage } from '../AiMessage';
import type { AiRequest } from '../AiRequest';
import type { HostedAgentImage, HostedImageExecution, HostedImageReceipt } from '../hostedImage';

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
	/** Resolves a saved, incomplete tool call from a durable receipt after a worker restart. */
	recoverToolCall?(message: AiMessage, root: AiRequest): Promise<unknown | undefined>;
	/** Stores a provider-generated image and returns metadata for the conversation. */
	storeHostedImage?(image: HostedAgentImage, execution: HostedImageExecution): Promise<unknown>;
	/** Reopens the exact verified image under the same authorized run after a worker restart. */
	loadHostedImage?(image: HostedImageReceipt, execution: HostedImageExecution): Promise<Buffer>;
}
