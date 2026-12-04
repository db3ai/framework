import { Lexer, type Token, type Tokens } from 'marked';
import { h, type VNodeChild } from 'vue';
import { parseViewLink, type ViewRef } from '@db3.ai/app/views';

/** How Markdown opens `view:` links; without `openView` they read as plain text. */
export interface MarkdownViewOptions {
	/** Opens a view someone clicked. */
	openView?(view: ViewRef): void;
	/** A short icon for a kind, shown before its links. */
	viewIcon?(kind: string): string | undefined;
}

/** Allows explicit web links without executing schemes, credentials, HTML or implicit image requests. */
export function messageUrl(value: string): string | undefined {
	try {
		const url = new URL(value);
		return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
	} catch { return undefined; }
}

/** Decodes ordinary Markdown character references as text; Vue performs the final escaping. */
function characters(value: string): string {
	const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
	return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity: string) => {
		if (entity[0] !== '#') return named[entity.toLowerCase()] ?? match;
		const code = entity[1]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
		return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
	});
}

/** Converts a bounded Markdown token tree to literal Vue nodes, never HTML or a compiled template. */
function nodes(tokens: Token[], options: MarkdownViewOptions, depth = 0): VNodeChild[] {
	if (depth > 32) return ['[Nested content omitted]'];
	return tokens.map((token): VNodeChild => {
		/** Renders only the current token's known child tree. */
		const children = (items: Token[]) => nodes(items, options, depth + 1);
		switch (token.type) {
			case 'space': case 'def': return null;
			case 'hr': return h('hr');
			case 'br': return h('br');
			case 'heading': { const item = token as Tokens.Heading; return h(`h${Math.min(item.depth + 1, 6)}`, children(item.tokens)); }
			case 'paragraph': return h('p', children((token as Tokens.Paragraph).tokens));
			case 'blockquote': return h('blockquote', children((token as Tokens.Blockquote).tokens));
			case 'strong': return h('strong', children((token as Tokens.Strong).tokens));
			case 'em': return h('em', children((token as Tokens.Em).tokens));
			case 'del': return h('del', children((token as Tokens.Del).tokens));
			case 'codespan': return h('code', (token as Tokens.Codespan).text);
			case 'code': { const item = token as Tokens.Code; return h('pre', [h('code', { 'data-language': item.lang?.split(/\s/)[0] }, item.text)]); }
			case 'text': { const item = token as Tokens.Text; return item.tokens ? children(item.tokens) : characters(item.text); }
			case 'escape': return (token as Tokens.Escape).text;
			case 'html': return token.raw;
			case 'link': {
				const item = token as Tokens.Link;
				const view = parseViewLink(characters(item.href));
				if (view) return options.openView ? viewLink(view, children(item.tokens), options) : children(item.tokens);
				const href = messageUrl(characters(item.href));
				return href ? h('a', { href, title: item.title || undefined, target: '_blank', rel: 'noopener noreferrer' }, children(item.tokens)) : children(item.tokens);
			}
			case 'image': {
				const item = token as Tokens.Image;
				const href = messageUrl(characters(item.href));
				return href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, characters(item.text || 'Open image')) : characters(item.text);
			}
			case 'list': {
				const item = token as Tokens.List;
				return h(item.ordered ? 'ol' : 'ul', { start: item.ordered && item.start !== 1 ? item.start : undefined }, item.items.map(entry => h('li', [entry.task ? h('input', { type: 'checkbox', disabled: true, checked: entry.checked, 'aria-label': entry.checked ? 'Completed' : 'Incomplete' }) : null, ...children(entry.tokens)])));
			}
			case 'table': {
				const item = token as Tokens.Table;
				return h('div', { class: 'message-table' }, [h('table', [h('thead', [h('tr', item.header.map(cell => h('th', { scope: 'col' }, children(cell.tokens))))]), h('tbody', item.rows.map(row => h('tr', row.map(cell => h('td', children(cell.tokens))))))])]);
			}
			default: return token.raw;
		}
	});
}

/** A view link: a button that opens the view where the app shows views, never a navigation. */
function viewLink(view: ViewRef, label: VNodeChild[], options: MarkdownViewOptions): VNodeChild {
	const icon = options.viewIcon?.(view.kind);
	return h('button', { type: 'button', class: 'view-link inline rounded px-0.5 font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:bg-primary/10', 'data-kind': view.kind, onClick: () => options.openView!(view) }, [icon ? h('span', { class: 'view-link-icon mr-1 text-xs no-underline opacity-80', 'aria-hidden': 'true' }, icon) : null, ...label]);
}

/**
 * Renders Markdown, such as an AI's streamed reply, as literal Vue nodes: no HTML, no scripts
 * and no images loaded from the text. Web links open in a new tab; `view:` links call
 * `openView`. Very large text is shown as plain text to bound parsing work.
 *
 * @param text - The Markdown.
 * @param options - How view links open.
 */
export function markdownNodes(text: string, options: MarkdownViewOptions = {}): VNodeChild[] {
	if (text.length > 64_000) return [h('pre', { class: 'message-plain' }, text)];
	try { return nodes(Lexer.lex(text, { gfm: true }), options); }
	catch { return [h('p', text)]; }
}
