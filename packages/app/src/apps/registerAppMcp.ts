import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Apps } from './Apps';
import type { AppTool } from './appTools';
import { AppRouteError } from './AppRouteError';
import { callAppTool, type AppToolCaller } from './callAppTool';

/** The MCP versions served, newest first; a client asking for another gets the newest. */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'];

/** How the MCP server introduces itself, signs agents in and what it offers. */
export interface AppMcpOptions {
	/** Where it is served; defaults to `/mcp`. */
	path?: string;
	serverInfo: { name: string; title: string; version: string };
	/** Guidance an agent gets when it connects. */
	instructions?: string;
	/** From `appTools`; only these can be called. */
	tools: readonly AppTool[];
	/**
	 * The origin of the host's own pages. Browsers send `Origin`, so a call carrying any other is
	 * refused, keeping web pages from reaching the server through a visitor's network.
	 */
	origin: string;
	/** Signs the agent in from its request; throw `AppRouteError(401, …)` to refuse. Never accept cookies. */
	authorize(request: FastifyRequest): Promise<AppToolCaller>;
	/** A tool answer longer than this many characters is cut; defaults to 200,000. */
	maxText?: number;
}

type JsonRpcId = string | number | null;
interface JsonRpcRequest { jsonrpc?: unknown; id?: JsonRpcId; method?: unknown; params?: Record<string, unknown> }

const answer = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const failure = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const refused = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

/**
 * Serves app routes as an MCP server (Streamable HTTP, stateless, JSON answers). Each tool call runs
 * through `callAppTool` for the actor the host's `authorize` returns. Failures a route reports with
 * `AppRouteError` come back as tool errors the agent can read; anything else stays private and fails the request.
 */
export function registerAppMcp(server: FastifyInstance, apps: Apps<any>, options: AppMcpOptions): void {
	const path = options.path ?? '/mcp';
	const maxText = options.maxText ?? 200_000;
	const byName = new Map(options.tools.map(tool => [tool.name, tool]));
	const listed = options.tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }));

	/** Runs one tool, as `tools/call` answers it. */
	async function call(caller: AppToolCaller, name: unknown, args: unknown) {
		const tool = typeof name === 'string' ? byName.get(name) : undefined;
		if (!tool) return refused(`There is no tool called ${String(name)}.`);
		const answer = await callAppTool(apps, tool, caller, args, maxText);
		return answer.refused ? refused(answer.text) : { content: [{ type: 'text', text: answer.text }] };
	}

	server.post(path, { bodyLimit: 1_000_000 }, async (request, reply) => {
		if (request.headers.origin && request.headers.origin !== options.origin) return reply.code(403).send(failure(null, -32600, 'This MCP server takes no calls from web pages.'));
		let caller: AppToolCaller;
		try { caller = await options.authorize(request); }
		catch (error) {
			if (!(error instanceof AppRouteError)) throw error;
			return reply.code(error.statusCode === 403 ? 403 : 401).header('www-authenticate', 'Bearer').send(failure(null, -32001, error.message));
		}
		const message = request.body as JsonRpcRequest;
		if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return reply.code(400).send(failure(null, -32600, 'Send one JSON-RPC 2.0 request.'));
		if (message.id === undefined) return reply.code(202).send();
		const id = message.id;
		switch (message.method) {
			case 'initialize': {
				const asked = message.params?.protocolVersion;
				return answer(id, {
					protocolVersion: typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
					capabilities: { tools: { listChanged: false } },
					serverInfo: options.serverInfo,
					...(options.instructions ? { instructions: options.instructions } : {}),
				});
			}
			case 'ping': return answer(id, {});
			case 'tools/list': return answer(id, { tools: listed });
			case 'tools/call': return answer(id, await call(caller, message.params?.name, message.params?.arguments));
			default: return failure(id, -32601, `There is no method ${message.method}.`);
		}
	});
	/** No server-sent stream: every answer comes back on its own POST. */
	server.get(path, async (_request, reply) => reply.code(405).header('allow', 'POST').send());
}
