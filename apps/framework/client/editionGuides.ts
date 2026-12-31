import { editionLinks } from './generated/edition-links';
import type { EditionPage, EditionRelease, FrameworkLanguage } from './editionGuideTypes';
import { editionReleases } from './generated/edition-guides';
import { serviceSection } from './guideSections';
import { editionPath } from './siteRoutes';

export { editionReleases } from './generated/edition-guides';

/** Finds one exact documentation version and section. */
export function findEditionPage(language: FrameworkLanguage, version: string, sectionId: string): EditionPage | null {
	const release = editionReleases.find(candidate => candidate.language === language && candidate.version === version);
	const section = release && (release.sections.find(candidate => candidate.id === sectionId) ?? serviceSection(release, sectionId));
	return release && section ? { release, section } : null;
}

/** Switches language at the shared topic when that topic exists in the target guide. */
export function editionSwitches(page: EditionPage, topic = '') {
	return editionLinks.map(choice => {
		const release = editionReleases.find(item => item.language === choice.language && item.version === page.release.version) ?? choice;
		const section = findEditionPage(release.language, release.version, page.section.id)!.section;
		const relatedTopic = topic && section.topics.some(candidate => candidate.id === topic);
		return {
			language: release.language,
			label: release.label,
			version: release.version,
			href: editionPath(release.language, release.version, section.id, relatedTopic ? topic : ''),
			sectionOverview: Boolean(topic && !relatedTopic),
		};
	});
}

/** Finds a guide section's machine-readable Markdown under the same version. */
export function editionMarkdownPath(page: EditionPage): string {
	return editionPath(page.release.language, page.release.version, page.section.id) + '.md';
}

/** Lists all Markdown guides for one edition release. */
export function editionIndexPath(release: EditionRelease): string {
	return editionPath(release.language, release.version, 'llms.txt');
}
