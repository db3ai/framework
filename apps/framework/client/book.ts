import type { DocArticle } from './docs';
import type { EditionRelease, FrameworkLanguage } from './editionGuideTypes';
import { articleSections } from './articleContent';
import { availableGroups, guidePath, topicLabel } from './guideNavigation';

/** A printable volume uses either a reference catalogue or the original chapter manuscripts. */
export interface BookSource {
	language: FrameworkLanguage;
	version: string;
	label: string;
	articles?: DocArticle[];
	release?: EditionRelease;
}

/**
 * Print the source guide once. Topic pages are often overlapping selections of
 * the same headings, so retain those as index links instead of repeating code.
 */
export function bookChapters(source: BookSource) {
	const articles = new Map(source.articles?.map(article => [article.id, article]));
	const manuscripts = new Map(source.release?.sections.map(section => [section.id, section]));
	return availableGroups(source.version).map(({ label, ids }, index) => {
		const topics = ids.map(id => {
			const href = guidePath(source.language, source.version, id);
			const section = manuscripts.get(id);
			const article = articles.get(id);
			const samples = new Map(article?.codeSamples?.map(sample => [sample.id, sample]));
			return {
				id, href, label: topicLabel(id), article,
				sections: article ? articleSections(article).map(item => ({ ...item, sample: samples.get(item.codeSampleId ?? '') })) : [],
				// Each manuscript has its own heading namespace on the web.
				html: section?.html.replace(/( id="|href="#)([^"]+)"/g, '$1' + id + '-$2"')
					.replace(/href="([^"]+)"/g, (match, path: string) => {
						const target = path.split('/').at(-1)!;
						return manuscripts.has(target) && path === guidePath(source.language, source.version, target)
							? 'href="#page-' + target + '"' : match;
					}),
				description: section?.description ?? article?.summary,
				title: section?.title ?? article?.title,
			};
		});
		return { label, number: index + 1, topics, pages: topics.filter(topic => topic.title) };
	});
}
