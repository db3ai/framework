<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import DocsHeader from './components/DocsHeader.vue';
import DocsSearch from './components/DocsSearch.vue';
import LandingHeader from './components/LandingHeader.vue';
import LandingPage from './components/LandingPage.vue';
import LearningPage from './components/LearningPage.vue';
import SiteHeader from './site-header/SiteHeader.vue';
import type { DocArticle } from './docs';
import { findLearningCourse } from './learning';
import { documentationPageMetadata, type DocumentationPageKind } from './pageMetadata';
import { browserDocumentationLocation, documentationPath, parseDocumentationRoute } from './siteRoutes';

const props = defineProps<{
	initialLocation: string;
	initialReader?: typeof import('./articleReader');
}>();

const reader = shallowRef(props.initialReader);
const initialRoute = parseDocumentationRoute(props.initialLocation);
const routeArticle = initialRoute.kind === 'article' ? reader.value?.findArticle(initialRoute.articleId) : null;
const activeArticle = shallowRef(routeArticle);
const landingOpen = ref(initialRoute.kind === 'landing');
const learningCourseId = ref(initialRoute.kind === 'learning' ? initialRoute.courseId : '');
const learningOpen = ref(initialRoute.kind === 'learning' && (!initialRoute.courseId || Boolean(findLearningCourse(initialRoute.courseId))));
const notFound = ref(initialRoute.kind === 'not-found' || (initialRoute.kind === 'article' && !routeArticle) || (initialRoute.kind === 'learning' && Boolean(initialRoute.courseId) && !findLearningCourse(initialRoute.courseId)));
const searchOpen = ref(false);
const navigationOpen = ref(false);

const searchFailed = ref(false);
const loadingGuide = ref(false);
let navigationId = 0;

/** Load search data only after the palette opens, including via its keyboard shortcut. */
async function prepareSearch(open: boolean): Promise<void> {
	if (!open || reader.value) return;

	searchFailed.value = false;
	try {
		reader.value = await import('./articleReader');
	} catch {
		searchFailed.value = true;
	}
}

watch(searchOpen, prepareSearch);

/**
 * Makes one article current through the canonical browser history path.
 *
 * @param article - Documentation article selected by the reader.
 */
function selectArticle(article: DocArticle): void {
	navigateToLocation(documentationPath(article.id));
}

/**
 * Opens a landing-page destination by its stable article identifier.
 *
 * @param target - Framework page path or documentation article identifier.
 */
function navigateTo(target: string): void {
	navigateToLocation(target.startsWith('/framework') ? target : documentationPath(target));
}

/**
 * Opens the command-search surface.
 */
function openSearch(): void {
	searchOpen.value = true;
}

/**
 * Closes the mobile navigation surface.
 */
function closeNavigation(): void {
	navigationOpen.value = false;
}

/**
 * Closes mobile navigation when the reader presses Escape.
 *
 * @param event - Browser keyboard event.
 */
function handleKeydown(event: KeyboardEvent): void {
	if (event.key === 'Escape') navigationOpen.value = false;
}

/**
 * Intercepts ordinary same-origin documentation anchors for client navigation.
 *
 * Modified clicks retain native browser behaviour so readers can open a page
 * in a new tab, while JavaScript-free clients can always follow the real href.
 *
 * @param event - Document-level browser click event.
 */
function handleDocumentClick(event: MouseEvent): void {
	if (
		event.defaultPrevented
		|| event.button !== 0
		|| event.metaKey
		|| event.ctrlKey
		|| event.shiftKey
		|| event.altKey
	) return;

	const target = event.target;
	const anchor = target instanceof Element
		? target.closest<HTMLAnchorElement>('a[data-docs-navigation]')
		: null;

	if (!anchor || anchor.target || anchor.hasAttribute('download')) return;

	const url = new URL(anchor.href, window.location.href);

	if (url.origin !== window.location.origin || parseDocumentationRoute(url.href).kind === 'not-found') return;

	event.preventDefault();
	navigateToLocation(`${url.pathname}${url.search}${url.hash}`);
}

/**
 * Pushes one canonical path and updates the rendered route without reloading.
 *
 * @param location - Root-relative landing or documentation URL.
 */
function navigateToLocation(location: string): void {
	const current = browserDocumentationLocation(window.location);

	if (current !== location) window.history.pushState(null, '', location);

	void syncFromLocation(location);
}

/**
 * Synchronizes application state from a server or browser URL.
 *
 * @param location - Absolute or relative URL to render.
 */
async function syncFromLocation(location: string): Promise<void> {
	const requestId = ++navigationId;
	loadingGuide.value = false;
	const route = parseDocumentationRoute(location);

	searchOpen.value = false;
	navigationOpen.value = false;

	if (route.kind === 'landing') {
		landingOpen.value = route.kind === 'landing';
		learningOpen.value = false;
		notFound.value = false;
		applyBrowserDocumentHead(route.kind, null);
		scrollToSection(route.sectionId);
		return;
	}

	if (route.kind === 'learning' && (!route.courseId || findLearningCourse(route.courseId))) {
		landingOpen.value = false;
		learningOpen.value = true;
		learningCourseId.value = route.courseId;
		notFound.value = false;
		applyBrowserDocumentHead('learning', null, route.courseId);
		scrollToSection(route.sectionId);
		return;
	}

	if (route.kind === 'article') {
		if (!reader.value) {
			loadingGuide.value = true;
			try {
				reader.value = await import('./articleReader');
			} catch {
				// Preserve the server-rendered destination if an old tab loses its versioned chunk.
				if (requestId === navigationId) window.location.reload();
				return;
			}
			if (requestId !== navigationId) return;
			loadingGuide.value = false;
		}

		const article = reader.value.findArticle(route.articleId);

		if (article) {
			landingOpen.value = false;
			learningOpen.value = false;
			notFound.value = false;
			activeArticle.value = article;
			applyBrowserDocumentHead('article', article);

			const canonical = documentationPath(article.id, route.sectionId);

			if (browserDocumentationLocation(window.location) !== canonical) {
				window.history.replaceState(null, '', canonical);
			}

			scrollToSection(route.sectionId);
			return;
		}
	}

	landingOpen.value = false;
	learningOpen.value = false;
	notFound.value = true;
	applyBrowserDocumentHead('not-found', null);
	scrollToSection('');
}

/**
 * Restores the browser URL after back or forward history navigation.
 */
function syncFromBrowser(): void {
	void syncFromLocation(browserDocumentationLocation(window.location));
}

/**
 * Scrolls to an article section or to the beginning of the new page.
 *
 * @param sectionId - Optional decoded section identifier.
 */
function scrollToSection(sectionId: string): void {
	void nextTick(() => {
		if (sectionId) {
			document.getElementById(sectionId)?.scrollIntoView({
				behavior: 'smooth',
				block: 'start',
			});
			return;
		}

		window.scrollTo({ top: 0, behavior: 'smooth' });
	});
}

/**
 * Keeps title, canonical, search, and social metadata aligned after navigation.
 *
 * @param kind - Resolved client page kind.
 * @param article - Canonical article for an article page.
 */
function applyBrowserDocumentHead(kind: DocumentationPageKind, article: DocArticle | null, courseId = ''): void {
	const metadata = documentationPageMetadata(kind, article, courseId);
	const existingCanonical = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
	const canonicalOrigin = existingCanonical?.href
		? new URL(existingCanonical.href).origin
		: window.location.origin;

	document.title = metadata.title;
	setMetaContent('name', 'description', metadata.description);
	setMetaContent('name', 'robots', metadata.robots);
	setMetaContent('property', 'og:title', metadata.description ? metadata.title : undefined);
	setMetaContent('property', 'og:description', metadata.description);
	setMetaContent('property', 'og:type', metadata.openGraphType);
	setMetaContent(
		'property',
		'og:url',
		metadata.canonicalPath ? new URL(metadata.canonicalPath, `${canonicalOrigin}/`).toString() : undefined,
	);

	if (metadata.canonicalPath) {
		const canonical = existingCanonical ?? document.createElement('link');

		canonical.rel = 'canonical';
		canonical.href = new URL(metadata.canonicalPath, `${canonicalOrigin}/`).toString();
		if (!existingCanonical) document.head.append(canonical);
	} else {
		existingCanonical?.remove();
	}
}

/**
 * Creates, updates, or removes one managed document meta element.
 *
 * @param attribute - Meta key namespace used by standard or Open Graph tags.
 * @param name - Metadata field name.
 * @param content - New content, or undefined to remove the field.
 */
function setMetaContent(
	attribute: 'name' | 'property',
	name: string,
	content: string | undefined,
): void {
	const selector = `meta[${attribute}="${name}"]`;
	const existing = document.head.querySelector<HTMLMetaElement>(selector);

	if (!content) {
		existing?.remove();
		return;
	}

	const element = existing ?? document.createElement('meta');

	element.setAttribute(attribute, name);
	element.content = content;
	if (!existing) document.head.append(element);
}

onMounted(() => {
	syncFromBrowser();
	window.addEventListener('keydown', handleKeydown);
	window.addEventListener('popstate', syncFromBrowser);
	document.addEventListener('click', handleDocumentClick);
});

onBeforeUnmount(() => {
	window.removeEventListener('keydown', handleKeydown);
	window.removeEventListener('popstate', syncFromBrowser);
	document.removeEventListener('click', handleDocumentClick);
});
</script>

<template>
	<div class="min-h-screen bg-canvas text-canvas-fg">
		<a class="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-canvas focus:p-4" href="#main">Skip to content</a>
		<SiteHeader section="framework" />
		<div
			v-if="loadingGuide"
			role="status"
			class="fixed top-3 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-border bg-canvas px-4 py-2 text-sm shadow-sm"
		>
			Loading guide…
		</div>
		<template v-if="landingOpen">
			<LandingHeader
				@navigate="navigateTo"
				@open-search="openSearch"
			/>
			<LandingPage />
		</template>

		<template v-else-if="learningOpen">
			<LandingHeader @navigate="navigateTo" @open-search="openSearch" />
			<LearningPage :course="learningCourseId ? findLearningCourse(learningCourseId) : null" />
		</template>

		<template v-else-if="notFound">
			<DocsHeader
				@open-navigation="navigationOpen = true"
				@open-search="openSearch"
			/>
			<main id="main" tabindex="-1" class="docs-article mx-auto min-h-[70vh] max-w-4xl">
				<p class="landing-section-label">404</p>
				<h1>Documentation page not found</h1>
				<p>The requested page is not part of this framework documentation version.</p>
				<a class="landing-primary-action mt-8 inline-flex" href="/">
					Return to db3.ai
				</a>
			</main>
		</template>

		<template v-else>
			<DocsHeader
				@open-navigation="navigationOpen = true"
				@open-search="openSearch"
			/>

			<component
				:is="reader.Workspace"
				v-if="reader && activeArticle"
				:article="activeArticle"
				:navigation-open="navigationOpen"
				@close="closeNavigation"
				@select="selectArticle"
			/>
		</template>

		<DocsSearch
			v-model:open="searchOpen"
			:reader="reader"
			:failed="searchFailed"
			@select="selectArticle"
		/>
	</div>
</template>
