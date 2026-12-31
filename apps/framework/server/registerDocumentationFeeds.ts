import { availableGroups } from '../client/guideNavigation.js';
import { archives } from '../client/tagged.js';
import { editionPages } from '../client/guideSections.js';
import { guideIntroduction } from '../client/documentationMarkdown.js';
import { editionIndexPath, editionReleases } from '../client/editionGuides.js';
import { editionContracts } from '../client/generated/edition-guides.js';
import { editionPath } from '../client/siteRoutes.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { docArticles } from '../client/docs.js';
import { articleReferencePath } from '../client/articleContent.js';
import { documentationSourceContent } from '../client/generated/documentation-sources.js';
import { documentationArticleMarkdown, documentationOrigin, documentationRobotsText, documentationSitemapXml, llmsFullText, llmsText } from '../client/documentationMarkdown.js';

/**
 * Public configuration for the documentation discovery feeds.
 */
export interface DocumentationFeedsOptions {
	/** Canonical website origin. Defaults to https://db3.ai. */
	origin?: string;
}

const documentCacheControl = 'public, max-age=300, stale-while-revalidate=86400';

/**
 * Registers canonical Markdown, AI discovery, sitemap, and crawler routes.
 *
 * Article routes are registered as explicit static paths from the trusted
 * documentation registry. The browser never supplies code, source paths, or
 * commands for the server to resolve or execute.
 *
 * @param server - Fastify website instance that owns the documentation routes.
 * @param options - Optional canonical-origin override for previews and tests.
 */
export function registerDocumentationFeeds(
	server: FastifyInstance,
	options: DocumentationFeedsOptions = {},
): void {
	const origin = documentationOrigin(options.origin);
	const llmsDocument = llmsText({ origin });
	const llmsFullDocument = llmsFullText({ origin });
	const sitemapDocument = documentationSitemapXml({ origin });
	const robotsDocument = documentationRobotsText({ origin });

	server.get('/framework/llms.txt', async (_request, reply) => {
		return sendDocument(reply, 'text/plain; charset=utf-8', llmsDocument);
	});

	server.get('/framework/llms-full.txt', async (_request, reply) => {
		return sendDocument(reply, 'text/plain; charset=utf-8', llmsFullDocument);
	});

	server.get('/framework/sitemap.xml', async (_request, reply) => {
		return sendDocument(reply, 'application/xml; charset=utf-8', sitemapDocument);
	});

	server.get('/framework/robots.txt', async (_request, reply) => {
		return sendDocument(reply, 'text/plain; charset=utf-8', robotsDocument);
	});

	for (const { path, markdown } of Object.values(editionContracts)) {
		server.get(path, async (_request, reply) =>
			sendDocument(reply, 'text/markdown; charset=utf-8', markdown),
		);
	}
	for (const { version, articles } of archives) {
		const base = editionPath('typescript', version, 'llms.txt').slice(0, -'llms.txt'.length);
		const archiveIndex = ['# TypeScript · framework-' + version];
		for (const id of availableGroups(version).flatMap(group => group.ids)) {
			const article = articles.find(item => item.id === id)!;
			const canonical = new URL(base + article.id, origin);
			archiveIndex.push('- [' + article.title + '](' + canonical + '.md)');
			const markdown = documentationArticleMarkdown(article, { origin, catalogue: articles, includeSourceDocument: false })
				.replaceAll(new URL('/framework/docs/', origin).href, new URL(base, origin).href);
			server.get(base + article.id + '.md', async (_request, reply) => {
				reply.header('link', '<' + canonical + '>; rel="canonical"');
				return sendDocument(reply, 'text/markdown; charset=utf-8', 'TypeScript · framework-' + version + '\n\n' + markdown);
			});
		}
		server.get(base + 'llms.txt', async (_request, reply) => sendDocument(reply, 'text/plain; charset=utf-8', archiveIndex.join('\n\n') + '\n'));
	}

	for (const release of editionReleases) {
		const pages = editionPages(release);
		const index = [
			`# db3 Framework for ${release.label}`,
			`Version: ${release.version}`,
			...pages.map(section => `- [${section.title}](${new URL(editionPath(release.language, release.version, section.id) + '.md', origin)})`),
			...(release.language === 'python' ? [] : [`- [Shared behaviour contracts](${new URL(editionContracts[release.version].path, origin)})`]),
		].join('\n\n') + '\n';
		server.get(editionIndexPath(release), async (_request, reply) =>
			sendDocument(reply, 'text/plain; charset=utf-8', index),
		);
		for (const section of pages) {
			const path = editionPath(release.language, release.version, section.id);
			const canonical = new URL(path, origin).toString();
			const body = [
				`# ${section.title} · ${release.label}`,
				`Version: ${release.version}\n\n[Edition guide index](${new URL(editionIndexPath(release), origin)})`,
				section.description,
				...(release.language !== 'python' && ['welcome', 'app', 'getting-started'].includes(section.id) ? [guideIntroduction(release.language, release.version, origin)] : []),
				section.markdown,
			].join('\n\n') + '\n';
			server.get(path + '.md', async (_request, reply) => {
				reply.header('link', `<${canonical}>; rel="canonical"`);
				return sendDocument(reply, 'text/markdown; charset=utf-8', body);
			});
		}
	}

	for (const article of docArticles) {
		const encodedArticleId = encodeURIComponent(article.id);
		const articleDocument = documentationArticleMarkdown(article, { origin });
		const referencePath = articleReferencePath(article);
		if (referencePath) {
			const source = (documentationSourceContent as Readonly<Record<string, string>>)[article.sourcePath];
			if (!source) throw new Error(`Missing public reference for ${article.id}. Regenerate documentation.`);
			server.get(referencePath, async (_request, reply) => {
				return sendDocument(reply, 'text/markdown; charset=utf-8', source);
			});
		}


		server.get(`/framework/docs/${encodedArticleId}.md`, async (_request, reply) => {
			reply.header('link', `<${new URL(`/framework/docs/${encodedArticleId}`, origin).toString()}>; rel="canonical"`);

			return sendDocument(reply, 'text/markdown; charset=utf-8', articleDocument);
		});
	}
}

/**
 * Applies stable discovery-document headers and sends a generated body.
 *
 * @param reply - Active Fastify response.
 * @param contentType - Exact text or XML content type for the feed.
 * @param body - Complete generated document body.
 * @returns Fastify reply after the document has been sent.
 */
function sendDocument(reply: FastifyReply, contentType: string, body: string): FastifyReply {
	return reply
		.type(contentType)
		.header('cache-control', documentCacheControl)
		.header('content-language', 'en')
		.send(body);
}
