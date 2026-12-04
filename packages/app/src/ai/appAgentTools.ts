import { tool } from '@openai/agents';
import { callAppTool, type AppTool, type AppToolCaller, type Apps } from '@db3.ai/app/apps';
import type { AgentTool } from './contracts/Agent';

/**
 * Routes as tools of an `Agent`, so an app's own AI reads and acts through exactly the routes people
 * and outside MCP agents call, with the same checks. `tools` come from `appTools`; build them with
 * `fixed` naming the path parameters `caller.params` fills, such as the organization and environment
 * the agent works in, so it can only reach those. A refusal is the text the agent reads.
 */
export function appAgentTools(apps: Apps<any>, tools: readonly AppTool[], caller: AppToolCaller, maxText = 40_000): AgentTool[] {
	return tools.map(entry => Object.assign(tool({
		name: entry.name, description: entry.description, strict: false,
		parameters: entry.inputSchema as never,
		execute: async (raw: unknown) => (await callAppTool(apps, entry, caller, typeof raw === 'string' ? JSON.parse(raw || '{}') : raw, maxText)).text,
	}), { title: entry.annotations.title, description: entry.description }) as AgentTool);
}
