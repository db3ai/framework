import type { EditionRelease, EditionSection } from './editionGuideTypes';
import { guideIndex } from './generated/guide-index';
import { guideSubjects, isRelatedGuide } from './guideMap';

const indexes = new WeakMap<EditionRelease, Map<string, EditionSection>>();

/**
 * Index the safe, already rendered guide once per edition. A heading owns all nested
 * examples up to the next sibling. Fail closed if Markdown and HTML outlines diverge.
 */
function subjectIndex(release: EditionRelease): Map<string, EditionSection> {
	const existing = indexes.get(release);
	if (existing) return existing;
	const index = new Map<string, EditionSection>();
	for (const section of release.sections) {
		index.set(section.id, section);
		const starts = Array.from(section.markdown.matchAll(/^#{3,4} .+$/gm), match => match.index);
		const html = section.topics.map(item => section.html.indexOf('<h' + item.depth + ' id="' + item.id + '">'));
		if (html.some(offset => offset < 0) || starts.length !== html.length) throw new Error('Invalid guide outline for ' + section.id);
		section.topics.forEach((topic, start) => {
			let end = start + 1;
			while (end < section.topics.length && section.topics[end]!.depth > topic.depth) end++;
			index.set(topic.id, {
				...section, topics: section.topics.slice(start, end),
				html: section.html.slice(html[start], html[end]),
				markdown: section.markdown.slice(starts[start], starts[end]).trim(),
			});
		});
	}
	indexes.set(release, index);
	return index;
}

/** Compose a service page without copying examples or claiming API parity. */
export function serviceSection(release: EditionRelease, id: string): EditionSection | undefined {
	if (release.language === 'python' || !Object.hasOwn(guideIndex, id)) return;
	const index = subjectIndex(release);
	const parts = guideSubjects(id).map(subject => {
		const part = index.get(subject);
		if (!part) throw new Error('Missing guide topic ' + subject);
		return part;
	});
	const title = guideIndex[id]!;
	const description = isRelatedGuide(id)
		? 'Related ' + release.label + ' examples. This edition has no direct equivalent to the TypeScript “' + title + '” article.'
		: id === 'app' ? 'Configure the app, manage request state and shut down workers safely.'
		: parts.length === 1 && parts[0]!.topics.length > 1 ? parts[0]!.description : 'Examples from the ' + release.label + ' Notes app for ' + title + '.';
	return {
		id, title, description,
		topics: parts.flatMap(part => part.topics),
		html: parts.map(part => part.html).join('\n'),
		markdown: parts.map(part => part.markdown).join('\n\n'),
	};
}

/** Enumerate each URL once, retaining complete, authored section pages at legacy URLs. */
export function editionPages(release: EditionRelease): EditionSection[] {
	if (release.language === 'python') return release.sections;
	const authored = new Set(release.sections.map(section => section.id));
	return [...release.sections, ...Object.keys(guideIndex).filter(id => !authored.has(id)).map(id => serviceSection(release, id)!)];
}
