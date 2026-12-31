import type { FrameworkLanguage } from './editionGuideTypes';
import { guideIndex, versions } from './generated/guide-index';
import { documentationPath, editionPath } from './siteRoutes';

/** Chapter order and the stable page IDs used by every reader, including Markdown. */
const chapters = [
	['Getting started', 'getting-started welcome philosophy concepts starter-app installation create-app'],
	['Structure', 'framework-structure public-contracts project-structure app app-config config apps add-a-service'],
	['Handle requests', 'handle-requests guide-api validation url ssr cookbook-streams'],
	['Authentication and security', 'authentication-and-security guide-auth auth security cookbook-secrets'],
	['Handle data', 'handle-data guide-workspace-notes guide-model-data active-record fields queries cookbook-transactions migrations guide-safe-migrations cache storage media console guide-files'],
	['Realtime', 'realtime events websocket in-app notifications realtime-kanban realtime-presence realtime-actions realtime-jobs realtime-chat realtime-deployments realtime-yjs realtime-ai realtime-approvals realtime-uploads realtime-inventory realtime-permissions'],
	['Workflows', 'workflows guide-background queue-overview scheduler flows example-queue cookbook-retries serialization mail billing'],
	['AI', 'ai ai-agents ai-conversations ai-memory ai-views ai-images ai-embeddings ai-server ai-usage ai-providers'],
	['Testing', 'test-a-request testing guide-testing solve-a-problem'],
	['db3 Cloud', 'cloud cloud-roles cloud-health logging dock dock-processes dock-servers'],
	['API reference', 'api-reference package-app package-pure ' + Object.keys(guideIndex).filter(id => id.endsWith('-api') && id !== 'guide-api').join(' ')],
] as const;

/** Names shared across editions, independent of the wording of a particular article title. */
const topicLabels: Record<string, string> = {
	...guideIndex,
	'getting-started': 'Overview',
	'handle-requests': 'Overview',
	'authentication-and-security': 'Overview',
	'handle-data': 'Overview',
	realtime: 'Overview',
	workflows: 'Overview',
	cloud: 'Overview',
	dock: 'Get started with Dock',
	'framework-structure': 'Framework map',
	'add-a-service': 'Add a service',
	'ai-server': 'Local AI Server',
	'guide-testing': 'Test a workflow',
	'guide-auth': 'Sign-in workflow',
};

/** Return the short title used for the same topic in every edition. */
export function topicLabel(id: string): string {
	return topicLabels[id]!;
}

/** Keep long-lived main URLs and use explicit edition and tag segments for snapshots. */
export function guidePath(language: FrameworkLanguage, version: string, id: string, topic = ''): string {
	return language === 'typescript' && version === 'main'
		? documentationPath(id, topic) : editionPath(language, version, id, topic);
}

/**
 * Language guides have a common contents list. The separate TypeScript source
 * references contain only the articles published in that precise snapshot.
 */
export function availableGroups(version: string) {
	const tag = versions.find(item => item.version === version);
	return chapters.map(([label, list]) => {
		const ids = list.split(' ').filter(id => tag ? tag.ids.includes(id) : version !== 'main' || Object.hasOwn(guideIndex, id));
		return { label, ids };
	}).filter(group => group.ids.length);
}

/** Resolve the sidebar, search, breadcrumb and neighbours from a single reading order. */
export function guideNavigation(language: FrameworkLanguage, version: string, id: string) {
	const groups = availableGroups(version).map(({ label, ids }, index) => {
		const topics = ids.map((target, offset) => ({
			id: target, label: topicLabel(target), href: guidePath(language, version, target),
			chapter: label, number: index + 1, position: offset + 1,
		}));
		return { label, number: index + 1, topics, first: topics[0]! };
	});
	const pages = groups.flatMap(group => group.topics);
	const index = pages.findIndex(page => page.id === id);
	const current = pages[index];
	if (!current) throw new Error('Unregistered documentation page ' + id);
	return {
		groups, current, chapter: groups[current.number - 1]!,
		previous: pages[index - 1], next: pages[index + 1],
	};
}

/** Navigation state for one page in a specific language and release. */
export type GuideNavigation = ReturnType<typeof guideNavigation>;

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
