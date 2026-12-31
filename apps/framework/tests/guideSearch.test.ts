import assert from 'node:assert/strict';
import test from 'node:test';
import { createGuideSearch, pageTitles } from '../client/guideSearch';
import { serviceDirectory } from '../client/serviceDirectory';
import { availableGroups } from '../client/guideNavigation';
import { findArticle } from '../client/docs';
import { editionPages } from '../client/guideSections';
import { editionReleases } from '../client/editionGuides';
import { serviceProfiles } from '../client/generated/service-profiles';
import { archives } from '../client/tagged';

test('questions find the responsible service even before the full index loads', () => {
	const search = createGuideSearch('go', '0.2.0', pageTitles('0.2.0'));
	for (const [query, id] of Object.entries({
		'how do I add a new service': 'add-a-service',
		'how do I run a task later': 'queue-overview',
		'run a task every night': 'scheduler',
		'send an email': 'mail',
		'semantic search': 'ai-embeddings',
		'queue contract': 'queue-api',
		'login': 'auth',
	})) assert.equal(search(query)[0]?.href, '/framework/docs/go/0.2.0/' + id, query);
	assert.deepEqual(search(' '), []);
	assert.deepEqual(search('zzzzzzz'), []);
});

test('code hits link to the exact section and repeated passages appear only once', () => {
	const passage = { id: 'apps', anchor: 'concepts', title: 'Create a feature', terms: 'definesubapp' };
	const search = createGuideSearch('typescript', 'main', [...pageTitles('main'), passage, passage]);
	assert.equal(search('defineSubApp')[0]?.href, '/framework/docs/apps#concepts');
	assert.equal(search('defineSubApp').filter(hit => hit.id === 'apps').length, 1);
});

test('every service profile belongs to its source and resolves its published contract', () => {
	const directory = serviceDirectory('typescript', 'main');
	assert.equal(directory.length, serviceProfiles.length);
	assert.equal(new Set(directory.map(item => item.guide)).size, directory.length);
	for (const service of directory) {
		assert.ok(findArticle(service.guide)?.packageName.startsWith('@db3.ai/app/' + service.owner));
		if (service.reference) assert.ok(findArticle(service.api)?.codeSamples?.length, service.api);
	}
	const contracts = availableGroups('main').flatMap(group => group.ids).filter(id => id.endsWith('-api') && id !== 'guide-api');
	assert.deepEqual(directory.filter(item => item.reference).map(item => item.api).sort(), contracts.sort());
	for (const release of editionReleases) {
		const pages = editionPages(release);
		for (const item of serviceDirectory(release.language, release.version)) {
			assert.ok(pages.some(page => page.id === item.guide));
			if (item.reference) assert.ok(pages.some(page => page.id === item.api));
		}
	}
	for (const archive of archives) {
		for (const item of serviceDirectory('typescript', archive.version)) {
			if (item.reference) assert.ok(archive.articles.some(article => article.id === item.api));
		}
	}
});
