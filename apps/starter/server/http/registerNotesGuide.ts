import { readFileSync } from 'node:fs';
import { SSR_APP_MARKER, SSR_HEAD_MARKER, type SsrRenderContext, type SsrRenderResult } from '@db3.ai/app/ssr';
import { fastifySsr } from '@db3.ai/app/ssr/fastify';
import { applyViteSsrManifest, type ViteSsrManifest } from '@db3.ai/app/ssr/vite';
import { escapeHtml } from '@db3.ai/pure/strings';
import type { FastifyInstance } from 'fastify';

const GUIDE = '/guide';
const ASSISTANT = '/guide/notes-assistant';
const NOINDEX = 'noindex, nofollow';
const ASSET_PREFIX = '/assets/notes-guide/';
const GUIDE_STYLE = 'client/notes-guide/guide.css';
const ARTICLE_STYLE = 'client/notes-guide/article.css';
const pageHeaders = {
	'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
	'referrer-policy': 'no-referrer',
	'x-content-type-options': 'nosniff',
};
const template = `<!doctype html>
<html lang="en"><head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	${SSR_HEAD_MARKER}
</head><body>${SSR_APP_MARKER}</body></html>`;

/** Editorial content embedded in each Notes edition. */
interface NotesGuideCopy {
	index: { title: string; description: string };
	assistant: { title: string; description: string; steps: string[] };
	missingTitle: string;
}

/** Manifest entry IDs and hashed CSS bytes produced by the same client build. */
interface NotesGuideAssets {
	manifest: ViteSsrManifest;
	files: Record<string, string | undefined>;
}

/** Registers the public guide and its scoped rendered not-found response. */
export async function registerNotesGuide(server: FastifyInstance, origin: string): Promise<void> {
	const copy = JSON.parse(readFileSync(new URL('./notes-guide.json', import.meta.url), 'utf8')) as NotesGuideCopy;
	const assets = JSON.parse(readFileSync(new URL('./notes-guide-assets.json', import.meta.url), 'utf8')) as NotesGuideAssets;
	server.get(`${ASSET_PREFIX}*`, async (request, reply) => {
		const css = assets.files[request.url.split('?', 1)[0]!];
		if (css === undefined) {
			return reply.code(404).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send('Guide asset not found');
		}
		return reply.header('cache-control', 'public, max-age=31536000, immutable').type('text/css; charset=utf-8').send(css);
	});
	await server.register(fastifySsr({
		template,
		routes: [GUIDE, `${GUIDE}/*`],
		/** Adds client build files used by the selected public document. */
		render(context) {
			const result = renderGuide(context, copy, origin);
			applyViteSsrManifest(context, assets.manifest, { preloadJavaScript: false });
			return result;
		},
	}));
}

/** Builds the selected guide document and records the styles used by that render. */
function renderGuide(context: SsrRenderContext, copy: NotesGuideCopy, origin: string): SsrRenderResult {
	const path = context.request.url.split('?', 1)[0]!.replace(/\/$/, '');
	context.modules.add(GUIDE_STYLE);
	if (path !== GUIDE && path !== ASSISTANT) {
		context.head.title = copy.missingTitle;
		context.head.meta.push({ name: 'robots', content: NOINDEX });
		return {
			status: 404,
			headers: { ...pageHeaders, 'cache-control': 'no-store', 'x-robots-tag': NOINDEX },
			appHtml: `<main><h1>${escapeHtml(copy.missingTitle)}</h1><a href="${GUIDE}">Browse the Notes guide</a></main>`,
		};
	}
	const article = path === ASSISTANT;
	const { title, description } = article ? copy.assistant : copy.index;
	const canonical = new URL(path, origin).href;
	context.head.title = title;
	context.head.meta.push(
		{ name: 'description', content: description },
		{ property: 'og:title', content: title },
		{ property: 'og:description', content: description },
		{ property: 'og:type', content: article ? 'article' : 'website' },
		{ property: 'og:url', content: canonical },
	);
	context.head.link.push({ rel: 'canonical', href: canonical });
	let body = `<a href="${ASSISTANT}">${escapeHtml(copy.assistant.title)}</a>`;
	if (article) {
		body = '<a href="/notes/assistant.html">Open Notes assistant</a>';
		if (copy.assistant.steps.length) {
			context.modules.add(ARTICLE_STYLE);
			body = `<ol>${copy.assistant.steps.map(step => `<li>${escapeHtml(step)}</li>`).join('')}</ol>${body}`;
		}
		context.head.script.push({ attributes: { type: 'application/ld+json' }, content: JSON.stringify({
			'@context': 'https://schema.org', '@type': 'Article', headline: title, description, mainEntityOfPage: canonical,
		}) });
	}
	return {
		headers: { ...pageHeaders, 'cache-control': 'public, max-age=300, stale-while-revalidate=3600' },
		appHtml: `<main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p>${body}</main>`,
	};
}
