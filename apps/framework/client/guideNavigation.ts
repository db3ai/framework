import type { FrameworkLanguage } from './editionGuideTypes';
import { guideIndex, versions } from './generated/guide-index';
import { groups } from './guideMap';
import { documentationPath, editionPath } from './siteRoutes';

/** Service groups shared by the reader and the machine-readable indexes. */
export const serviceGroups = [
	...groups.map(([label, list]) => ({ label, ids: list.split(' ') })),
	{ label: 'API references', ids: Object.keys(guideIndex).filter(id => id.endsWith('-api') && id !== 'guide-api') },
];

/** Keep long-lived main URLs and use explicit edition and tag segments for snapshots. */
export function guidePath(language: FrameworkLanguage, version: string, id: string, topic = ''): string {
	return language === 'typescript' && version === 'main'
		? documentationPath(id, topic) : editionPath(language, version, id, topic);
}

/** Keep the service index within the selected version. */
export function availableGroups(version: string) {
	const tag = versions.find(item => item.version === version);
	return serviceGroups.map(group => ({
		...group, ids: group.ids.filter(id => !tag || tag.ids.includes(id)),
	})).filter(group => group.ids.length > 0);
}

/** A first vertical slice links the application lifecycle to the services it coordinates. */
export const firstSteps = [
	['installation', 'Install the framework'],
	['app', 'Start the app'],
	['guide-api', 'Handle a request'],
	['auth', 'Check access'],
	['active-record', 'Save a note'],
	['queue-overview', 'Queue work'],
	['ai-agents', 'Run an agent'],
	['testing', 'Test the result'],
] as const;

/** A shared introduction for people and coding agents onboarding to a service. */
export const orientation = 'The app owns long-lived services. Each request supplies its own identity and context. Authorize each request before reading a record. For background work, pass the record ID and the scope the worker needs to check access. For a coding agent, start with the versioned Markdown index and verify each change against the example for your language.';

/** Map detailed service pages to the eight overview sections available in the Python preview. */
export function pythonGuideSection(id: string): string {
	const subject = id === 'queue-api' ? 'queue-overview' : id === 'guide-api' ? id : id.replace(/-api$/, '');
	for (const { label, ids } of serviceGroups) {
		if (label === 'API references') continue;
		const section = label === 'Start here' ? 'getting-started' : label.toLowerCase().replaceAll(' ', '-');
		if (section === id || ids.includes(subject)) return section;
	}
	return 'getting-started';
}
