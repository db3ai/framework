import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createSsrRenderContext, type DocumentHeadAttributes } from '@db3.ai/app/ssr';
import { applyViteSsrManifest, type ViteSsrManifest } from '@db3.ai/app/ssr/vite';

/** Portable production manifest input and expected document links. */
interface ViteAssetCase {
	manifest: ViteSsrManifest;
	modules: string[];
	headLinks: DocumentHeadAttributes[];
	expected: DocumentHeadAttributes[];
}

test('selects the shared Vite manifest links in render order', () => {
	const fixture = JSON.parse(readFileSync(new URL('../fixtures/vite-ssr-assets-v1.json', import.meta.url), 'utf8')) as ViteAssetCase;
	for (const preloadJavaScript of [true, false]) {
		const context = createSsrRenderContext({ method: 'GET', url: '/guide/article', headers: {} });
		context.modules = new Set(fixture.modules);
		context.head.link = [...fixture.headLinks];
		applyViteSsrManifest(context, fixture.manifest, { preloadJavaScript });
		const expected = fixture.expected.filter(link => preloadJavaScript || link.rel !== 'modulepreload');
		assert.deepEqual(context.head.link, expected);
	}
});
