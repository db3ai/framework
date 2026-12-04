/**
 * Something an AI or a person can link to from chat text: a kind, such as `file` or `preview`,
 * and the id of one thing of that kind. Apps register the kinds they can show.
 */
export interface ViewRef {
	/** The kind of thing, such as `file`, `preview` or `todo`. */
	kind: string;
	/** Which one, as its kind names it, such as a file's ULID. */
	id: string;
	/** A pinned version, when the kind keeps versions; empty means the latest. */
	version?: string;
}

const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const PART = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * The link for a view, used as a Markdown link target: `[the plan](view:file/01J…)`.
 *
 * @param ref - The kind, id and optional version.
 * @returns `view:<kind>/<id>` or `view:<kind>/<id>@<version>`.
 * @throws Error when a part has characters a link cannot carry.
 */
export function viewLink(ref: ViewRef): string {
	if (!KIND.test(ref.kind) || !PART.test(ref.id) || (ref.version !== undefined && !PART.test(ref.version))) throw new Error(`Not a valid view: ${ref.kind}/${ref.id}`);
	return `view:${ref.kind}/${ref.id}${ref.version ? `@${ref.version}` : ''}`;
}

/**
 * Reads a view link, so chat text can open views without running any other kind of link.
 *
 * @param href - A link target from Markdown.
 * @returns The view, or null when the link is not a well formed view link.
 */
export function parseViewLink(href: string): ViewRef | null {
	const match = /^view:([^/]+)\/([^@/]+)(?:@([^@/]+))?$/.exec(href.trim());
	if (!match || !KIND.test(match[1]!) || !PART.test(match[2]!) || (match[3] !== undefined && !PART.test(match[3]))) return null;
	return match[3] ? { kind: match[1]!, id: match[2]!, version: match[3] } : { kind: match[1]!, id: match[2]! };
}
