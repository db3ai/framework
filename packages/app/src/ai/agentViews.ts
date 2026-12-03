import type { AgentViewKind } from './contracts/AgentViewKind';

/**
 * The instructions section that tells an agent how to show people things by linking them.
 *
 * @param kinds - The view kinds the agent has.
 * @returns Markdown for the instructions, or an empty string when it has none.
 */
export async function viewInstructions(kinds: AgentViewKind[]): Promise<string> {
	if (!kinds.length) return '';
	const sections = await Promise.all(kinds.map(async kind => `## ${kind.kind}\n${(await kind.instructions()).trim()}`));
	return `# Showing things

People read your replies in a chat that opens links of the form [label](view:<kind>/<id>) in a viewer beside it. Link what you made or mean in a normal sentence, such as "I drew the [booking flow](view:file/01J…)", and never paste the content again. Add @<version> to the id only to point at an older version. Use only ids you were given.

${sections.join('\n\n')}`;
}
