import { Agent, saveMemory, listMemories, type AgentTool, type AiConversation, type BaseAgentContext, type MemoryNote } from '@db3.ai/app/ai';
import { app } from '@db3.ai/app/server';

/** Trusted context supplied by your route or job, never selected by the model. */
export interface ProjectAgentContext extends BaseAgentContext {
	project: string;
}

/** Helps with one project, sees its earlier conversations and keeps notes about it. */
export class ProjectAgent extends Agent<ProjectAgentContext> {
	/** Lists the ten most recent related conversations and adds the lookup tools. */
	protected override readonly pastConversations = 10;

	/** Gives the agent its task. */
	async instructions(): Promise<string> {
		return 'Help with this project. Check earlier conversations and notes before asking again.';
	}

	/** This example needs no tools of its own; the framework adds the conversation and memory tools. */
	protected tools(): AgentTool[] {
		return [];
	}

	/** Conversations about another project are not related. */
	protected override conversationMetadata(): Record<string, string | null> {
		return { project: this.context.project };
	}

	/** Notes this agent saves and reads with its memory tools. */
	protected override memoryScope(): string {
		return `project:${this.context.project}`;
	}

	/** Tells open pages that a conversation has a new title, summary and icon. */
	protected override async onConversationSummarized(conversation: AiConversation): Promise<void> {
		await app().webSockets.channel(`project:${this.context.project}:chats`).publish('summarized', { id: conversation.id });
	}
}

/** Saves a note a person wrote, after your route checked they may edit the project. */
export async function saveProjectNote(project: string, subject: string, content: string): Promise<MemoryNote[]> {
	await saveMemory(`project:${project}`, subject, content);
	return await listMemories(`project:${project}`);
}
