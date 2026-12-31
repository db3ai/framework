import assert from 'node:assert/strict';
import test from 'node:test';
import { docArticles } from '../client/docs';
import { editionReleases, editionSwitches, findEditionPage } from '../client/editionGuides';
import { guideIndex, versions } from '../client/generated/guide-index';
import { availableGroups, firstSteps, guidePath, pythonGuideSection } from '../client/guideNavigation';
import { guideSubjects, isRelatedGuide } from '../client/guideMap';
import { editionPages } from '../client/guideSections';
import { parseEditionPath } from '../client/siteRoutes';
import { archives } from '../client/tagged';

test('each reference page has exactly one service group and a usable destination in every guide', () => {
	const ids = docArticles.map(article => article.id).sort();
	assert.deepEqual(Object.keys(guideIndex).sort(), ids);
	assert.deepEqual(availableGroups('main').flatMap(group => group.ids).sort(), ids);
	for (const release of editionReleases) {
		const pages = editionPages(release);
		assert.equal(new Set(pages.map(page => page.id)).size, pages.length);
		if (release.language === 'python') {
			assert.equal(pages.length, 8);
			for (const id of ids) assert.ok(findEditionPage('python', release.version, pythonGuideSection(id)), id);
			assert.equal(pythonGuideSection('queue-api'), 'workflows');
			assert.equal(pythonGuideSection('ai-embeddings'), 'ai');
			assert.equal(findEditionPage('python', '0.2.0', 'ai'), null);
			continue;
		}
		for (const id of ids) {
			const page = findEditionPage(release.language, release.version, id);
			assert.ok(page, release.label + ' ' + id);
			assert.ok(guideSubjects(id).length && page.section.markdown.trim() && page.section.html.trim(), id);
			const topics = page.section.topics.map(item => item.id);
			assert.equal(new Set(topics).size, topics.length, id);
			for (const topic of topics) assert.ok(page.section.html.includes('id="' + topic + '"'), topic);
			for (const choice of editionSwitches(page)) assert.equal(parseEditionPath(choice.href)?.section, id);
			if (isRelatedGuide(id)) assert.match(page.section.description, /Related/);
		}
		assert.equal(findEditionPage(release.language, release.version, 'constructor'), null);
	}
});

test('tagged navigation contains only release-owned articles and valid first steps', () => {
	assert.deepEqual(versions.map(tag => tag.version), archives.map(tag => tag.version));
	for (const tag of archives) {
		const ids = tag.articles.map(article => article.id);
		assert.deepEqual(availableGroups(tag.version).flatMap(group => group.ids).sort(), ids.sort());
		for (const [id] of firstSteps) assert.ok(ids.includes(id));
		assert.equal(ids.includes('dock'), !tag.version.startsWith('v0.1.'));
		assert.equal(guidePath('typescript', tag.version, 'app'), '/framework/docs/typescript/' + tag.version + '/app');
	}
	assert.equal(guidePath('typescript', 'main', 'app'), '/framework/docs/app');
});

test('switching languages retains the selected Notes release and service', () => {
	for (const version of ['0.1.0', '0.2.0']) {
		for (const language of ['typescript', 'go', 'rust'] as const) {
			const page = findEditionPage(language, version, 'queue-overview');
			assert.ok(page);
			const choices = editionSwitches(page);
			assert.deepEqual(choices.map(item => item.language), ['typescript', 'go', 'rust']);
			for (const item of choices) assert.equal(item.href, guidePath(item.language, version, 'queue-overview'));
		}
	}
});
