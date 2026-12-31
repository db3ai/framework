import type { FrameworkLanguage } from './editionGuideTypes';
import { availableGroups, guidePath, topicLabel } from './guideNavigation';
import { serviceFor } from './serviceDirectory';

/** One searchable passage with an anchor verified against its owning edition. */
export interface Passage {
	id: string;
	anchor: string;
	title: string;
	terms: string;
}

// Connect common questions to the vocabulary used in the public interface.
const intents: Record<string, string> = {
	'add-a-service': 'create implement custom own application service file layout conventions',
	'framework-structure': 'architecture organization organisation filesystem folders directory structure',
	'ai-embeddings': 'semantic vector similarity search find related notes',
	'ai-agents': 'assistant agent tool calls',
};

const stop = new Set('a an and are can do does for from give how i in is it me my new of on or the to want what where which with you your'.split(' '));

/** Keep API identifiers intact and also match their component words. */
export function words(text: string): string[] {
	const identifiers = text.replace(/([a-z])([A-Z])/g, '$1 $2');
	return [...new Set(((text + ' ' + identifiers).toLowerCase().match(/[a-z0-9]+/g) ?? [])
		.filter(word => !stop.has(word) && word.length > 1))];
}

/** Keep page titles searchable when an edition's content bundle is still loading or offline. */
export function pageTitles(version: string): Passage[] {
	return availableGroups(version).flatMap(group => group.ids.map(id => ({
		id, anchor: '', title: topicLabel(id), terms: '',
	})));
}

/**
 * Rank headings and code identifiers alongside the service's own task vocabulary.
 * A matching service contributes to its guide, while precise heading hits take
 * readers straight to the example. Keep only the best passage for each page.
 */
export function createGuideSearch(language: FrameworkLanguage, version: string, passages: Passage[]) {
	const chapters = new Map(availableGroups(version).flatMap(group => group.ids.map(id => [id, group.label] as const)));
	const entries = passages.map(({ id, anchor, title, terms }) => {
		const chapter = chapters.get(id)!;
		const label = topicLabel(id);
		const service = serviceFor(id);
		const primary = service?.guide === id;
		const titleWords = words(title);
		const concepts = words(primary && !anchor ? [service.input, service.action].join(' ') : '');
		const tasks = anchor ? [] : words([intents[id], primary ? service.terms : '', id.endsWith('-api') && id !== 'guide-api' ? 'contract' : ''].join(' '));
		return {
			id, title, chapter, label, href: guidePath(language, version, id, anchor),
			heading: new Set(titleWords), terms: new Set(terms.split(' ')), concepts: new Set(concepts),
			context: new Set(words(chapter + ' ' + label + ' ' + id)),
			primary, anchor, tasks: new Set(tasks),
		};
	});

	/** Exclude unrelated results for unknown words and favor exact names over prefixes. */
	return function search(query: string) {
		const phrase = query.trim().slice(0, 160).toLowerCase();
		const keys = words(query.trim().slice(0, 160)).slice(0, 14);
		if (!keys.length) return [];
		const ranked = [];
		for (const entry of entries) {
			let score = 0;
			let hits = 0;
			for (const key of keys) {
				const weight = entry.heading.has(key) ? 10 : !entry.anchor && entry.tasks.has(key) ? 10
					: !entry.anchor && entry.concepts.has(key) ? 6
					: entry.context.has(key) ? 5 : entry.terms.has(key) ? 3
					: key.length >= 3 && [...entry.heading].some(word => word.startsWith(key)) ? 4 : 0;
				if (weight) hits++;
				score += weight;
			}
			if (!hits) continue;
			if (entry.title.toLowerCase() === phrase) score += 20;
			// A complete identifier in the source outranks incidental hits on its camel-case words.
			if (entry.anchor && keys.length > 1 && entry.terms.has(phrase)) score += 24;
			if (!entry.anchor) score += entry.primary ? 2 : 1;
			ranked.push({ ...entry, score: score * hits / keys.length });
		}
		const seen = new Set<string>();
		return ranked.sort((a, b) => b.score - a.score).filter(item => {
			if (seen.has(item.id) || (item.anchor && seen.has('#' + item.title))) return false;
			seen.add(item.id);
			if (item.anchor) seen.add('#' + item.title);
			return true;
		}).slice(0, 12);
	};
}
