let counter = 0;

/**
 * Draws Mermaid source as SVG. Mermaid loads only the first time a diagram is shown, and runs
 * in strict mode so a diagram cannot add scripts or links that run code.
 *
 * @param source - Mermaid diagram source.
 * @returns The SVG markup.
 */
export async function mermaidSvg(source: string): Promise<string> {
	const { default: mermaid } = await import('mermaid');
	mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default' });
	return (await mermaid.render(`view-diagram-${++counter}`, source)).svg;
}
