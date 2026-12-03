import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from '@vue/server-renderer';
import type { ViewRef } from '@db3.ai/app/views';
import { markdownNodes } from '../views/markdownNodes';
import { csvRows } from '../views/file/csvRows';
import { fileRenderer } from '../views/file/fileRenderer';

/** Renders Markdown nodes to HTML the way a page would show them. */
async function html(text: string, open?: (view: ViewRef) => void): Promise<string> {
	return renderToString(createSSRApp({ render: () => h('div', markdownNodes(text, { openView: open, viewIcon: kind => kind === 'file' ? '▤' : undefined })) }));
}

describe('markdown view links', () => {
	it('turns view links into buttons with the kind and icon, and leaves other links as they were', async () => {
		const page = await html('See the [plan](view:file/01JABCDEFGHJKMNPQRSTVWXYZ0) and [docs](https://db3.ai/docs).', vi.fn());
		expect(page).toMatch(/<button type="button" class="view-link [^"]*" data-kind="file"><span class="view-link-icon [^"]*" aria-hidden="true">▤<\/span>plan<\/button>/);
		expect(page).toContain('<a href="https://db3.ai/docs" target="_blank" rel="noopener noreferrer">docs</a>');
	});

	it('shows view links as text when nothing opens views, and never runs other schemes', async () => {
		expect((await html('[plan](view:file/01JABCDEFGHJKMNPQRSTVWXYZ0)')).replace(/<!--.*?-->/g, '')).toBe('<div><p>plan</p></div>');
		expect(await html('[x](javascript:alert(1)) <script>alert(1)</script>', vi.fn())).not.toMatch(/<script|href="javascript/);
	});
});

describe('file viewer', () => {
	it('picks a renderer from the media type', () => {
		expect(['text/markdown', 'text/html', 'image/svg+xml', 'image/png', 'text/vnd.mermaid', 'text/csv', 'application/json', 'application/pdf'].map(fileRenderer)).toEqual(['markdown', 'page', 'page', 'image', 'diagram', 'table', 'text', 'download']);
	});

	it('reads quoted CSV cells and stops at the row limit', () => {
		expect(csvRows('name,note\r\nAda,"says ""hi"", twice"\nBob,"two\nlines"\n')).toEqual([['name', 'note'], ['Ada', 'says "hi", twice'], ['Bob', 'two\nlines']]);
		expect(csvRows('a\nb\nc\n', 2)).toEqual([['a'], ['b']]);
		expect(csvRows('a\tb', 10, '\t')).toEqual([['a', 'b']]);
	});
});
