import { serviceProfiles } from './generated/service-profiles';
import { availableGroups, guidePath } from './guideNavigation';
import type { FrameworkLanguage } from './editionGuideTypes';

/** Resolve the service behind a guide, API page or specialist walkthrough. */
export function serviceFor(id: string) {
	const guide = id === 'queue-api' ? 'queue-overview' : id.replace(/-api$/, '');
	return serviceProfiles.find(service => service.guide === guide)
		?? serviceProfiles.find(service => service.guide === (id.startsWith('ai-') && id !== 'ai-server' ? 'ai'
			: ['example-queue', 'guide-background', 'cookbook-retries'].includes(id) ? 'queue-overview' : ''));
}

/** Pair guides with their own public references without creating absent snapshot URLs. */
export function serviceDirectory(language: FrameworkLanguage, version: string) {
	const groups = availableGroups(version);
	const published = new Set(groups.flatMap(group => group.ids));
	return groups.flatMap(group => group.ids.flatMap(id => {
		const service = serviceProfiles.find(item => item.guide === id);
		if (!service) return [];
		const api = (id === 'queue-overview' ? 'queue' : id) + '-api';
		return [{
			...service, chapter: group.label, api,
			href: guidePath(language, version, id),
			reference: published.has(api) ? guidePath(language, version, api) : '',
		}];
	}));
}
