import { Agent, appAgentTools, type AgentTool, type AIProviderSelection, type BaseAgentContext } from '@db3.ai/app/ai';
import { app } from '@db3.ai/app/server';
import { selectWorkspaceMemoTools } from '../http/noteWorkspaceApi';

/** Persisted identity for workspace memo turns. */
export const workspaceMemoAssistantName = 'WorkspaceMemoAssistant';
type WorkspaceContext = BaseAgentContext & { user: string; scope: string };

/** Uses the app's described memo actions within the workspace admitted for this turn. */
export class WorkspaceMemoAssistant extends Agent<WorkspaceContext> {
	protected override readonly agentName = workspaceMemoAssistantName;

	/** Keeps memo turns in the existing workspace billing scope. */
	protected override creditSource(): string | null {
		return app().config.get('notes.assistantCredits', false) ? null : super.creditSource();
	}

	/** Resolves the server-owned model selection in either web or worker roles. */
	protected override provider(): AIProviderSelection | null {
		return app().config.get<AIProviderSelection | null>('notes.assistantProviders', null);
	}

	/** Tells the agent to use the tools for reading and intentional edits. */
	override async instructions(): Promise<string> {
		return 'Help the person manage this Notes workspace memo. Read the memo using its tool. Replace it only when the person asks.';
	}

	/** Fixes the route's workspace parameter to the already admitted scope. */
	protected override tools(): AgentTool[] {
		const application = app();
		return appAgentTools(application.apps, selectWorkspaceMemoTools(application.apps.routes()), {
			actor: { id: this.context.user, via: 'agent' },
			params: { organization: this.context.scope },
		});
	}
}
