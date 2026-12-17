import { createSSRApp, type App as VueApplication } from 'vue';
import App from './App.vue';
import { parseDocumentationRoute, parseEditionPath } from './siteRoutes';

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
	const edition = parseEditionPath(initialLocation);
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
