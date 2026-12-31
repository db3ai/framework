import { guideVersions, editionLinks } from './generated/edition-links';
import { versions } from './generated/guide-index';
import type { FrameworkLanguage } from './editionGuideTypes';

export const LANDING_PATH = '/framework';
export const LEARNING_PATH = '/framework/learn';
export const DOCUMENTATION_PATH_PREFIX = '/framework/docs/';

/**
 * Route shapes owned by the public documentation application.
 */
export type DocumentationRoute =
	| { kind: 'landing'; pathname: string; articleId: ''; sectionId: string }
	| { kind: 'learning'; pathname: string; articleId: ''; sectionId: string; courseId: string }
	| { kind: 'article'; pathname: string; articleId: string; sectionId: string }
	| { kind: 'not-found'; pathname: string; articleId: ''; sectionId: string };

/**
 * Parses a complete or relative documentation URL into its public route shape.
 *
 * Article existence is deliberately resolved by the documentation catalogue,
 * while this function owns only URL syntax shared by browser and server code.
 *
 * @param value - Absolute URL, root-relative path, or pathname to parse.
 * @returns Landing, article-shaped, or unsupported route information.
 */
export function parseDocumentationRoute(value: string): DocumentationRoute {
	const url = new URL(value || LANDING_PATH, 'https://db3.ai');
	const pathname = normalizePathname(url.pathname);
	const sectionId = decodeSegment(url.hash.replace(/^#/, ''));

	if (pathname === '/framework/docs') return { kind: 'article', pathname, articleId: 'welcome', sectionId };

	if (pathname === LANDING_PATH) {
		return {
			kind: 'landing',
			pathname,
			articleId: '',
			sectionId,
		};
	}

	if (pathname === LEARNING_PATH) {
		return { kind: 'learning', pathname, articleId: '', sectionId, courseId: '' };
	}

	if (pathname.startsWith(`${LEARNING_PATH}/`)) {
		const encodedCourseId = pathname.slice(LEARNING_PATH.length + 1);

		if (encodedCourseId && !encodedCourseId.includes('/')) {
			return { kind: 'learning', pathname, articleId: '', sectionId, courseId: decodeSegment(encodedCourseId) };
		}
	}

	if (pathname.startsWith(DOCUMENTATION_PATH_PREFIX)) {
		const encodedArticleId = pathname.slice(DOCUMENTATION_PATH_PREFIX.length);

		if (encodedArticleId && !encodedArticleId.includes('/')) {
			return {
				kind: 'article',
				pathname,
				articleId: decodeSegment(encodedArticleId),
				sectionId,
			};
		}
	}

	return {
		kind: 'not-found',
		pathname,
		articleId: '',
		sectionId,
	};
}

/**
 * Builds the canonical public path for an article and optional page section.
 *
 * @param articleId - Stable documentation article identifier.
 * @param sectionId - Optional in-page heading identifier.
 * @returns Root-relative canonical documentation URL.
 */
export function documentationPath(articleId: string, sectionId = ''): string {
	const path = `${DOCUMENTATION_PATH_PREFIX}${encodeURIComponent(articleId)}`;

	return sectionId ? `${path}#${encodeURIComponent(sectionId)}` : path;
}

/**
 * Returns the browser-visible path, query, and fragment for client navigation.
 *
 * @param location - Browser location-like value.
 * @returns Relative URL suitable for shared route parsing and history state.
 */
export function browserDocumentationLocation(
	location: Pick<Location, 'pathname' | 'search' | 'hash'>,
): string {
	return `${location.pathname}${location.search}${location.hash}`;
}

/**
 * Removes a trailing slash while preserving the root pathname.
 *
 * @param pathname - URL pathname to normalize.
 * @returns Stable public pathname.
 */
function normalizePathname(pathname: string): string {
	if (pathname === '/') return '/';

	return pathname.replace(/\/+$/, '') || '/';
}

/**
 * Decodes one URL path or fragment segment without making malformed URLs fatal.
 *
 * @param value - Encoded URL segment.
 * @returns Decoded segment, or its original value when decoding fails.
 */
function decodeSegment(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** Builds the canonical path for a specific edition guide and optional topic. */
export function editionPath(language: FrameworkLanguage, version: string, section: string, topic = ''): string {
	const path = `${DOCUMENTATION_PATH_PREFIX}${language}/${encodeURIComponent(version)}/${encodeURIComponent(section)}`;
	return topic ? `${path}#${encodeURIComponent(topic)}` : path;
}

/** Identifies versioned guide URLs without loading their content. */
export function parseEditionPath(value: string): { language: FrameworkLanguage; version: string; section: string } | null {
	const path = new URL(value, 'https://db3.ai').pathname;
	const match = /^\/framework\/docs\/(typescript|go|rust|python)\/([a-z0-9.-]+)\/([a-z0-9-]+)\/?$/.exec(path);
	if (!match) return null;

	const [, language, version, section] = match;
	if (language !== 'typescript' && language !== 'go' && language !== 'rust' && language !== 'python') return null;
	return { language, version, section };
}

/** Recognise only known book editions, leaving invalid release paths to the usual 404. */
export function parseBookPath(value: string) {
	const path = new URL(value, 'https://db3.ai').pathname;
	if (path === '/framework/docs/book') return { language: 'typescript' as const, version: 'main', label: 'TypeScript' };
	const route = parseEditionPath(value);
	if (route?.section !== 'book') return null;
	const { language, version } = route;
	const choice = editionLinks.find(item => item.language === language);
	const tagged = language === 'typescript' && versions.some(item => item.version === version);
	if (!choice || !(tagged || (language === 'python' ? choice.version === version : guideVersions.some(item => item === version)))) return null;
	return { language, version, label: choice.label };
}
