import type { EditionRelease, FrameworkLanguage } from '../client/editionGuideTypes';

type Snapshot = Pick<EditionRelease, 'language' | 'label' | 'version' | 'preview'>;
const languages = ['typescript', 'go', 'rust', 'python'] as const satisfies readonly FrameworkLanguage[];

/**
 * Build one switcher entry per language from the guide snapshots, newest first.
 * Historical previews can differ. From 1.0 each stable guide must be available
 * in every language before the site can promote that release to readers.
 */
export function editionCatalogue(snapshots: readonly Snapshot[]) {
	const stable = new Set(snapshots.map(item => item.version).filter(version => /^[1-9]\d*\.\d+\.\d+$/.test(version)));
	const entries = languages.map(language => {
		const guides = snapshots.filter(item => item.language === language);
		const current = guides[0];
		if (!current) throw new Error('Missing documentation for ' + language);
		if (new Set(guides.map(item => item.version)).size !== guides.length) {
			throw new Error('Duplicate guide version for ' + language);
		}
		for (const version of stable) {
			if (!guides.some(item => item.version === version && !item.preview)) {
				throw new Error('Missing stable guide for ' + language + ' ' + version);
			}
		}
		return {
			language, label: current.label, version: current.version,
			guides: guides.map(({ version, preview }) => ({ version, preview })),
		};
	});
	if (stable.size && new Set(entries.map(entry => entry.version)).size !== 1) {
		throw new Error('Select the same default documentation release for every language.');
	}
	return entries;
}
