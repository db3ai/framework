import { renderToString } from '@vue/server-renderer';
import type { SsrRenderer } from '@db3.ai/app/ssr';
import { createDocsApp } from './createDocsApp';
import { archives } from './tagged';
import { findArticle } from './docs';
import { documentationPageMetadata, type DocumentationPageMetadata } from './pageMetadata';
import { findEditionPage } from './editionGuides';
import { editionPath, parseBookPath, parseDocumentationRoute, parseEditionPath } from './siteRoutes';
import { findLearningCourse } from './learning';

/** Hydration state shared with the documentation client entry. */
interface DocsHydrationState {
	/** Server-rendered public location used for deterministic hydration. */
	location: string;
}

/**
 * Renders one canonical db3.ai framework documentation request.
 *
 * @param context - Framework-owned request render context.
 * @returns Rendered Vue markup, SEO metadata, hydration state, and status.
 */
export const render: SsrRenderer<DocsHydrationState> = async context => {
	// createDocsServer overwrites this internal header with its validated origin.
	const configuredOrigin = context.request.headers['x-db3-docs-origin'];
	const origin = typeof configuredOrigin === 'string' ? configuredOrigin : 'https://db3.ai';
	const url = requestUrl(context.request.url, origin);
	const location = `${url.pathname}${url.search}`;
	const route = parseDocumentationRoute(location);
	const editionRoute = parseEditionPath(location);
	const edition = editionRoute ? findEditionPage(editionRoute.language, editionRoute.version, editionRoute.section) : null;
	const article = route.kind === 'article' ? findArticle(route.articleId) : null;
	const tagged = editionRoute?.language === 'typescript'
		? archives.find(tag => tag.version === editionRoute.version)?.articles.find(item => item.id === editionRoute.section) : undefined;
	const book = parseBookPath(location);
	const notFound = !book && !tagged && !edition && (route.kind === 'not-found' || (route.kind === 'article' && !article) || (route.kind === 'learning' && Boolean(route.courseId) && !findLearningCourse(route.courseId)));
	const application = await createDocsApp(location);

	const metadata: DocumentationPageMetadata = book ? {
		title: 'db3 Framework · ' + book.label + ' ' + book.version + ' · Developer guide',
		canonicalPath: url.pathname, robots: 'noindex, follow',
	} : tagged && editionRoute ? {
		...documentationPageMetadata('article', tagged),
		title: tagged.title + ' · TypeScript ' + editionRoute.version + ' | db3 Framework',
		canonicalPath: editionPath('typescript', editionRoute.version, tagged.id),
	} : edition ? {
		title: `${edition.section.title} · ${edition.release.label} | db3 Framework`,
		description: edition.section.description,
		canonicalPath: editionPath(edition.release.language, edition.release.version, edition.section.id),
		openGraphType: 'article',
	} : documentationPageMetadata(notFound ? 'not-found' : route.kind, article, route.kind === 'learning' ? route.courseId : '');
	applyDocumentHead(context, metadata, origin);

	return {
		appHtml: await renderToString(application, context),
		status: notFound ? 404 : 200,
		state: { location },
		headers: {
			'cache-control': notFound
				? 'public, max-age=60'
				: 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600',
			...(notFound ? { 'x-robots-tag': 'noindex, nofollow' } : {}),
		},
	};
};

/**
 * Populates canonical metadata for a landing, article, or not-found render.
 *
 * @param context - Request-owned SSR context collecting document metadata.
 * @param metadata - Metadata resolved for this route.
 * @param origin - Trusted canonical origin selected by the owning HTTP server.
 */
function applyDocumentHead(
	context: Parameters<SsrRenderer<DocsHydrationState>>[0],
	metadata: DocumentationPageMetadata,
	origin: string,
): void {
	const canonical = metadata.canonicalPath ? canonicalUrl(metadata.canonicalPath, origin) : null;

	context.head.title = metadata.title;

	if (metadata.description) {
		context.head.meta.push(
			{ name: 'description', content: metadata.description },
			{ property: 'og:title', content: metadata.title },
			{ property: 'og:description', content: metadata.description },
			{ property: 'og:type', content: metadata.openGraphType },
			...(canonical ? [{ property: 'og:url', content: canonical }] : []),
		);
	}

	if (metadata.robots) context.head.meta.push({ name: 'robots', content: metadata.robots });
	if (canonical) context.head.link.push({ rel: 'canonical', href: canonical });
}

/**
 * Resolves an absolute public canonical URL for one application path.
 *
 * @param path - Root-relative canonical route.
 * @param origin - Trusted website origin from the request render context.
 * @returns Absolute db3.ai URL.
 */
function canonicalUrl(path: string, origin: string): string {
	return new URL(path, origin).toString();
}

/**
 * Parses a request URL against the public documentation origin.
 *
 * @param value - Relative URL supplied by the Fastify transport.
 * @param origin - Trusted website origin from the request render context.
 * @returns Complete URL used for route and metadata resolution.
 */
function requestUrl(value: string, origin: string): URL {
	return new URL(value, origin);
}
