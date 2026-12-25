export const workspaceFileAssistantName = 'WorkspaceFileAssistant';

/** Resolves files in a verified workspace independently of the actor's other workspaces. */
export function workspaceFileScope(id: string) {
	return { scopeType: 'notes.workspace', scopeId: id, key: 'agent-files' } as const;
}
