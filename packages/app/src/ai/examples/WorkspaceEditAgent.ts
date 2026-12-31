import {
	Agent,
	CODING_AGENT_INSTRUCTIONS,
	codingTools,
	type AgentTool,
	type BaseAgentContext,
	type CodingWorkspace,
} from '@db3.ai/app/ai';

/** Runs coding tools inside the workspace selected by trusted host code. */
export class WorkspaceEditAgent extends Agent<BaseAgentContext> {
	/** Binds an authenticated run and its isolated workspace. */
	constructor(context: BaseAgentContext, private readonly workspace: CodingWorkspace) {
		super(context);
	}

	/** Uses the framework coding prompt for reviewable source edits. */
	override async instructions(): Promise<string> {
		return CODING_AGENT_INSTRUCTIONS;
	}

	/** Stops active tools when the framework asks the run to stop. */
	protected override tools(): AgentTool[] {
		return codingTools(this.workspace, { signal: () => this.runSignal });
	}
}

// Supply the workspace and identity from your authorized route.
// await new WorkspaceEditAgent({ user: userId, scope: workspaceId }, workspace).run(task);
