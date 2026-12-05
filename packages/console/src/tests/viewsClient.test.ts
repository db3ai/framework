import { describe, expect, it, vi } from 'vitest';
import { computed, createSSRApp, effectScope, h, nextTick, ref } from 'vue';
import { renderToString } from '@vue/server-renderer';
import type { ViewRef } from '@db3.ai/app/views';
import { markdownNodes } from '../views/markdownNodes';
import { csvRows } from '../views/file/csvRows';
import { fileViewer, registerFileViewer } from '../views/file/fileViewers';
import '../views/file/builtInViewers';
import { useFileView, versionLabel } from '../views/file/useFileView';
import { useFileRead } from '../views/file/useFileRead';
import { readText } from '../views/file/readText';
import { readBytes } from '../views/file/readBytes';
import { sandboxDocument, SANDBOX_FRAME } from '../views/file/sandbox/sandboxFrame';
import { cellText, sheetsFrom } from '../views/file/viewers/excelSheets';
import { pdfBlob } from '../views/file/viewers/pdfBlob';
import { pageDocument } from '../views/file/pageFrame';
import { fitZoom, svgSize, zoomAt } from '../views/file/zoomPan';
import { useZoomPan } from '../views/file/useZoomPan';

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
	it('picks a viewer by file name, then extension, then media type, then any text', () => {
		const pick = (name: string, mimeType = 'application/octet-stream') => fileViewer({ name, mimeType })?.name ?? 'download';
		expect(['plan.md', 'mock.html', 'map.svg', 'cover.png', 'flow.mmd', 'people.csv', 'data.json', 'brief.docx', 'sums.xlsx', 'deck.pdf', 'notes.txt', 'archive.zip'].map(name => pick(name))).toEqual(['markdown', 'page', 'diagram', 'image', 'diagram', 'table', 'text', 'word', 'spreadsheet', 'pdf', 'text', 'download']);
		expect(['text/markdown', 'image/svg+xml', 'application/pdf', 'text/x-anything', 'application/zip'].map(type => pick('file', type))).toEqual(['markdown', 'diagram', 'pdf', 'text', 'download']);
		expect(pick('folder/BRIEF.DOCX')).toBe('word');
	});

	it('lets an app add a viewer for its own files, tried before the built-in ones', () => {
		const remove = registerFileViewer({ name: 'db3-app', filenames: ['db3.app.json', /^\.env(\..+)?$/], component: {} });
		expect(fileViewer({ name: 'apps/shop/db3.app.json', mimeType: 'application/json' })?.name).toBe('db3-app');
		expect(fileViewer({ name: '.env.production', mimeType: 'text/plain' })?.name).toBe('db3-app');
		expect(fileViewer({ name: 'other.json', mimeType: 'application/json' })?.name).toBe('text');
		remove();
		expect(fileViewer({ name: 'db3.app.json', mimeType: 'application/json' })?.name).toBe('text');
	});

	it('reads quoted CSV cells and stops at the row limit', () => {
		expect(csvRows('name,note\r\nAda,"says ""hi"", twice"\nBob,"two\nlines"\n')).toEqual([['name', 'note'], ['Ada', 'says "hi", twice'], ['Bob', 'two\nlines']]);
		expect(csvRows('a\nb\nc\n', 2)).toEqual([['a'], ['b']]);
		expect(csvRows('a\tb', 10, '\t')).toEqual([['a', 'b']]);
	});
});

describe('useFileView', () => {
	const versions = [{ id: 'v2', createdAt: null, conversation: 'c2', run: 'r2' }, { id: 'v1', createdAt: null, conversation: 'c1', run: 'r1' }];
	/** A download route serving one Markdown item with two versions. */
	function serve() {
		const requests: string[] = [];
		vi.stubGlobal('fetch', vi.fn(async (address: string) => {
			requests.push(address);
			if (address.endsWith('?about')) return Response.json({ id: 'item', name: 'plan.md', mimeType: 'text/markdown', size: 3, version: 'v2', versions });
			return new Response(`text of ${address.split('/').at(-1)}`);
		}));
		return requests;
	}
	/** Lets the reads in flight finish. */
	const settle = async () => { for (let index = 0; index < 5; index++) { await new Promise(resolve => setTimeout(resolve)); await nextTick(); } };

	it('opens a link to an older version on that version, and Latest shows the newest', async () => {
		const requests = serve();
		const scope = effectScope();
		const [file, preview] = scope.run(() => {
			const opened = useFileView(ref({ kind: 'file', id: 'item', version: 'v1' }), id => `/files/${id}`);
			const shown = computed(() => opened.about.value ? { name: opened.about.value.name, mimeType: opened.about.value.mimeType, url: opened.source.value } : null);
			return [opened, useFileRead(computed(() => shown.value ?? { name: '', mimeType: '', url: '' }), (url, signal) => url ? readText(url, signal) : Promise.resolve({ text: '', truncated: false }))] as const;
		})!;
		await settle();
		expect(file.version.value).toBe('v1');
		expect(file.shown.value).toMatchObject({ id: 'v1', conversation: 'c1' });
		expect(preview.value.value?.text).toBe('text of v1');
		file.version.value = '';
		await settle();
		expect(file.shown.value).toMatchObject({ id: 'v2', conversation: 'c2' });
		expect(file.source.value).toBe('/files/item');
		expect(preview.value.value?.text).toBe('text of item');
		expect(requests).toEqual(['/files/v1?about', '/files/v1', '/files/item']);
		scope.stop();
		vi.unstubAllGlobals();
	});

	it('labels versions with their number, time and what the app adds', () => {
		const list = [{ id: 'v2', createdAt: '2026-12-04T14:02:00Z', conversation: 'c2' }, { id: 'v1', createdAt: null, conversation: null }];
		const chats: Record<string, string> = { c2: 'Booking flow' };
		expect(versionLabel(list, 0, version => chats[version.conversation ?? ''])).toMatch(/^Latest \(v2\) · .+ · Booking flow$/);
		expect(versionLabel(list, 1, version => chats[version.conversation ?? ''])).toBe('v1');
	});

	it('says when the file is gone', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
		const scope = effectScope();
		const file = scope.run(() => useFileView(ref({ kind: 'file', id: 'item' }), id => `/files/${id}`))!;
		await settle();
		expect(file.error.value).toBe('This file is no longer available.');
		scope.stop();
		vi.unstubAllGlobals();
	});
});

describe('pages', () => {
	it('puts a page\'s network policy before anything the page holds', () => {
		const page = pageDocument('<script>fetch("/api/me")</script>');
		expect(page.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\';')).toBe(true);
		expect(page.endsWith('<script>fetch("/api/me")</script>')).toBe(true);
	});
});

describe('diagram zoom and pan', () => {
	it('reads an SVG\'s size from its viewBox, else its width and height', () => {
		expect(svgSize('<svg id="m" width="100%" style="max-width: 640px" viewBox="-8 -8 640.5 1200">')).toEqual({ width: 640.5, height: 1200 });
		expect(svgSize('<svg width="300" height="150px"><rect/></svg>')).toEqual({ width: 300, height: 150 });
		expect(svgSize('<div>no svg</div>')).toBeNull();
	});

	it('fits a small diagram up to fill its space, centred', () => {
		expect(fitZoom({ width: 400, height: 1000 }, { width: 1032, height: 1032 })).toEqual({ scale: 1, x: 316, y: 16 });
		expect(fitZoom({ width: 100, height: 100 }, { width: 1032, height: 1032 }).scale).toBe(4);
	});

	it('zooms around the pointer so the point under it stays put', () => {
		const view = zoomAt({ scale: 1, x: 10, y: 20 }, 2, 110, 120);
		expect(view).toEqual({ scale: 2, x: -90, y: -80 });
		// The diagram point under the pointer, (100, 100), is still at (110, 120).
		expect([view.x + 100 * view.scale, view.y + 100 * view.scale]).toEqual([110, 120]);
		expect(zoomAt(view, 1000, 0, 0).scale).toBe(8);
	});
});

describe('useZoomPan', () => {
	/** A 1000 × 1000 viewport at the page's corner, and a controller for 500 × 500 content. */
	function controller() {
		const element = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }), setPointerCapture: () => {} } as unknown as HTMLElement;
		const scope = effectScope();
		const zoom = scope.run(() => useZoomPan(ref(element), ref({ width: 500, height: 500 })))!;
		return { zoom, scope };
	}

	it('fits, then stops refitting once someone pans, until Fit', () => {
		const { zoom, scope } = controller();
		zoom.fit();
		expect(zoom.view.value).toEqual({ scale: 1.936, x: 16, y: 16 });
		zoom.down({ pointerId: 1, clientX: 100, clientY: 100 });
		zoom.move({ pointerId: 1, clientX: 130, clientY: 90 });
		zoom.up({ pointerId: 1 });
		expect(zoom.view.value).toMatchObject({ x: 46, y: 6 });
		expect(zoom.fitted.value).toBe(false);
		expect(zoom.key('0')).toBe(true);
		expect(zoom.fitted.value).toBe(true);
		scope.stop();
	});

	it('keeps the content under the fingers during a pinch', () => {
		const { zoom, scope } = controller();
		zoom.view.value = { scale: 1, x: 0, y: 0 };
		zoom.down({ pointerId: 1, clientX: 0, clientY: 0 });
		zoom.down({ pointerId: 2, clientX: 100, clientY: 0 });
		// Fingers spread symmetrically, one event at a time.
		zoom.move({ pointerId: 1, clientX: -50, clientY: 0 });
		zoom.move({ pointerId: 2, clientX: 150, clientY: 0 });
		expect(zoom.view.value.scale).toBeCloseTo(2);
		expect(zoom.view.value.x).toBeCloseTo(-50);
		zoom.up({ pointerId: 1 });
		zoom.up({ pointerId: 2 });
		scope.stop();
	});

	it('zooms with Ctrl or ⌘ and the wheel, and pans with the wheel alone', () => {
		const { zoom, scope } = controller();
		zoom.view.value = { scale: 1, x: 0, y: 0 };
		zoom.wheel({ ctrlKey: false, metaKey: false, deltaX: 10, deltaY: 20, clientX: 0, clientY: 0 });
		expect(zoom.view.value).toEqual({ scale: 1, x: -10, y: -20 });
		zoom.wheel({ ctrlKey: true, metaKey: false, deltaX: 0, deltaY: -200, clientX: 0, clientY: 0 });
		expect(zoom.view.value.scale).toBeCloseTo(Math.E);
		expect(zoom.percent.value).toBe('272%');
		scope.stop();
	});
});

describe('sandbox frames', () => {
	it('run only their own script, with no origin and no network', () => {
		expect(SANDBOX_FRAME).not.toContain('allow-same-origin');
		const page = sandboxDocument('https://cloud.example/assets/wordFrame-1.js', 'https://cloud.example', 'p{color:red}</style><script>x</script>');
		expect(page).toContain(`content="default-src 'none'; script-src https://cloud.example/assets/wordFrame-1.js; style-src 'unsafe-inline'; img-src data:; font-src data:"`);
		expect(page.match(/<script/g)).toHaveLength(1);
		expect(page).toContain('<meta name="db3-parent-origin" content="https://cloud.example">');
		expect(() => sandboxDocument('javascript:alert(1)', 'https://cloud.example')).toThrow();
		expect(sandboxDocument('https://cloud.example/a.js?x=" onload="y;z', 'https://cloud.example')).not.toMatch(/" onload/);
	});
});

describe('reading bytes', () => {
	it('stops a file too big to show without reading all of it', async () => {
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(4 * 1024 * 1024)); } });
		vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
		const scope = effectScope();
		const read = scope.run(() => useFileRead(ref({ name: 'big.docx', mimeType: '', url: '/files/big' }), (url, signal) => readBytes(url, 25 * 1024 * 1024, signal)))!;
		for (let index = 0; index < 20 && !read.tooLarge.value; index++) { await new Promise(resolve => setTimeout(resolve)); await nextTick(); }
		expect(read.tooLarge.value).toBe(true);
		expect(read.error.value).toBe('');
		expect(pulled).toBeLessThanOrEqual(9);
		scope.stop();
		vi.unstubAllGlobals();
	});

	it('shows a PDF only when it starts like one, always labelled as a PDF', async () => {
		expect((await pdfBlob(new Blob(['%PDF-1.7\n...'], { type: 'text/html' }))).type).toBe('application/pdf');
		await expect(pdfBlob(new Blob(['<script>alert(1)</script>']))).rejects.toThrow('This file is not a PDF.');
	});
});

describe('Excel sheets', () => {
	it('keeps only names and text cells from the frame\'s answer', () => {
		expect(cellText(new Date('2026-12-05T00:00:00Z'))).toBe('2026-12-05');
		expect(cellText(new Date('2026-12-05T09:30:00Z'))).toBe('2026-12-05 09:30:00Z');
		expect(cellText(null)).toBe('');
		expect(sheetsFrom([{ name: 'Costs', rows: [['Item', 'Price'], ['Tea', 3], [{ toString: () => '<b>x</b>' }]] }, { name: 5, rows: 'nope' }])).toEqual([
			{ name: 'Costs', rows: [['Item', 'Price'], ['Tea', '3'], ['<b>x</b>']], truncated: false },
			{ name: 'Sheet 2', rows: [], truncated: false },
		]);
		expect(sheetsFrom('nope')).toEqual([]);
	});
});
