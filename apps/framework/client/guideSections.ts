import type { EditionRelease, EditionSection } from './editionGuideTypes';
import { availableGroups } from './guideNavigation';
import { documentationPath } from './siteRoutes';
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
		if (section.id === 'getting-started' && release.language !== 'python') {
			// Preserve the published quickstart ahead of the sections for local package maintainers.
			const config = section.topics.findIndex(topic => topic.id === 'read-application-configuration');
			if (config < 1 || !starts[0] || !html[0]) throw new Error('Missing quickstart or configuration boundary');
			index.set('quickstart', { ...section, topics: [], html: section.html.slice(0, html[0]), markdown: section.markdown.slice(0, starts[0]).trim() });
			index.set('installation', {
				...section, topics: section.topics.slice(0, config),
				html: section.html.slice(0, html[config]), markdown: section.markdown.slice(0, starts[config]).trim(),
			});
		}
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

/** Only reuse Python material that actually covers the selected subject. */
const pythonSubjects: Record<string, string> = {
	welcome: 'choose-your-first-example',
	'starter-app': 'run-a-redis-worker',
	installation: 'run-a-redis-worker',
	'guide-api': 'handle-requests',
	'queue-overview': 'workflows',
	'guide-background': 'run-a-redis-worker',
	'example-queue': 'workflows',
	'cookbook-retries': 'workflows',
	serialization: 'handle-data',
	security: 'authentication-and-security',
	'ai-server': 'install-the-ai-server search-a-website',
	'ai-embeddings': 'embed-text-in-python',
};

/** A known page with no preview guide still has its own URL, explanation and next step. */
function previewGap(id: string, title: string): EditionSection {
	const description = 'The Python developer preview has no dedicated guide for “' + title + '”.';
	const note = 'This preview focuses on Redis workers and local embeddings. ';
	const href = documentationPath(id);
	const label = 'Read the TypeScript guide';
	return {
		id, title, description, topics: [],
		html: '<p>' + note + '<a href="' + href + '">' + label + '</a>.</p>',
		markdown: note + '[' + label + '](' + href + '.md).',
	};
}

/** Compose a service page without copying examples or claiming API parity. */
export function serviceSection(release: EditionRelease, id: string): EditionSection | undefined {
	if (!Object.hasOwn(guideIndex, id)) return;
	const title = guideIndex[id]!;
	const python = release.language === 'python';
	const subjects = python ? pythonSubjects[id]?.split(' ') : guideSubjects(id);
	if (!subjects?.length) return python ? previewGap(id, title) : undefined;
	const index = subjectIndex(release);
	if (id === 'welcome' && !python) {
		const description = 'Start with the Notes application and follow a request from the browser to a background worker.';
		const note = 'Use the next topic to learn how an application, a request and a worker share services. Then install the framework and try a request in ' + release.label + '.';
		return { id, title, description, topics: [], html: '<p>' + note + '</p>', markdown: note };
	}
	const selections = !python && id === 'starter-app' ? ['quickstart', ...(release.language === 'typescript' ? ['run-locally'] : [])]
		: !python && id === 'installation' ? ['installation'] : subjects;
	const parts = selections.map(subject => {
		const part = index.get(subject);
		if (!part) throw new Error('Missing guide topic ' + subject);
		return part;
	});
	const description = python ? parts[0]!.description : isRelatedGuide(id)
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
	return availableGroups(release.version).flatMap(group => group.ids.map(id => {
		const section = release.sections.find(item => item.id === id) ?? serviceSection(release, id);
		if (!section) throw new Error('Missing guide page ' + release.label + ' ' + id);
		return section;
	}));
}
