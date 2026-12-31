import { createSSRApp, type App as VueApplication } from 'vue';
import { versions } from './generated/guide-index';
import App from './App.vue';
import { parseBookPath, parseDocumentationRoute, parseEditionPath } from './siteRoutes';

/**
 * Creates an isolated hydratable documentation application for one URL.
 *
 * The URL is passed as a prop rather than read from browser globals so the same
 * component tree can render deterministically on the server and in the client.
 *
 * @param initialLocation - Root-relative request URL rendered by this app.
 * @returns Vue SSR application ready for rendering or hydration.
 */
export async function createDocsApp(initialLocation: string): Promise<VueApplication> {
	const book = parseBookPath(initialLocation);
	if (book) {
		const { default: BookApp } = await import('./components/BookApp.vue');
		const source = book.version === 'main' ? { ...book, articles: (await import('./docs')).docArticles }
			: book.version.startsWith('v') ? { ...book, articles: (await import(`../content/editions/typescript-${book.version.slice(1)}.json`, { with: { type: 'json' } })).default.articles }
			: { ...book, release: (await import('./editionGuides')).editionReleases.find(item => item.language === book.language && item.version === book.version) };
		return createSSRApp(BookApp, { source });
	}
	const edition = parseEditionPath(initialLocation);
	if (edition?.language === 'typescript' && versions.some(tag => tag.version === edition.version && tag.ids.includes(edition.section))) {
		const [{ default: TaggedApp }, { default: archive }] = await Promise.all([
			import('./components/TaggedApp.vue'),
			import(`../content/editions/typescript-${edition.version.slice(1)}.json`, { with: { type: 'json' } }),
		]);
		return createSSRApp(TaggedApp, { id: edition.section, version: edition.version, articles: archive.articles });
	}
	if (edition) {
		const { findEditionPage } = await import('./editionGuides');
		const page = findEditionPage(edition.language, edition.version, edition.section);
		if (page) {
			const { default: EditionApp } = await import('./components/EditionApp.vue');
			return createSSRApp(EditionApp, { page });
		}
	}

	const initialReader = parseDocumentationRoute(initialLocation).kind === 'article'
		? await import('./articleReader')
		: undefined;

	return createSSRApp(App, { initialLocation, initialReader });
}
