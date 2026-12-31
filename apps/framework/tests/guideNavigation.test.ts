import assert from 'node:assert/strict';
import test from 'node:test';
import { docArticles } from '../client/docs';
import { editionReleases, editionSwitches, findEditionPage } from '../client/editionGuides';
import { guideIndex, versions } from '../client/generated/guide-index';
import { availableGroups, firstSteps, guidePath, guideNavigation } from '../client/guideNavigation';
import { isRelatedGuide } from '../client/guideMap';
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
		assert.deepEqual(pages.map(page => page.id), availableGroups('0.2.0').flatMap(group => group.ids));
		for (const [offset, section] of pages.entries()) {
			const navigation = guideNavigation(release.language, release.version, section.id);
			assert.ok(navigation.current.label);
			assert.equal(navigation.previous?.id, pages[offset - 1]?.id);
			assert.equal(navigation.next?.id, pages[offset + 1]?.id);
			for (const link of section.html.matchAll(/href="(\/framework\/docs\/[^"]+)"/g)) {
				const target = parseEditionPath(link[1]!);
				if (target) assert.ok(findEditionPage(target.language, target.version, target.section), link[1]);
			}
		}
		for (const id of ids) {
			const page = findEditionPage(release.language, release.version, id);
			assert.ok(page, release.label + ' ' + id);
			assert.ok(page.section.markdown.trim() && page.section.html.trim(), id);
			const topics = page.section.topics.map(item => item.id);
			assert.equal(new Set(topics).size, topics.length, id);
			for (const topic of topics) assert.ok(page.section.html.includes('id="' + topic + '"'), topic);
			for (const choice of editionSwitches(page)) assert.equal(parseEditionPath(choice.href)?.section, id);
			if (release.language !== 'python' && isRelatedGuide(id)) assert.match(page.section.description, /Related/);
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
			assert.deepEqual(choices.map(item => item.language), ['typescript', 'go', 'rust', 'python']);
			for (const item of choices) assert.equal(item.href, guidePath(item.language, item.language === 'python' ? '0.1.0a1' : version, 'queue-overview'));
		}
	}
});

test('edition gaps explain availability and preserve exact topic identity in both directions', () => {
	const python = findEditionPage('python', '0.1.0a1', 'ai-agents')!;
	assert.match(python.section.description, /no dedicated guide/);
	assert.match(python.section.html, /\/framework\/docs\/ai-agents/);
	assert.match(findEditionPage('python', '0.1.0a1', 'ai-server')!.section.markdown, /db3-ai prepare/);
	assert.match(findEditionPage('go', '0.2.0', 'ai-server')!.section.description, /Python only/);
	assert.equal(findEditionPage('python', '0.2.0', 'ai'), null);
	const agent = findEditionPage('rust', '0.2.0', 'ai-agents')!;
	const switches = editionSwitches(agent, 'run-a-file-defined-agent');
	assert.match(switches.find(item => item.language === 'go')!.href, /ai-agents#run-a-file-defined-agent$/);
	assert.match(switches.find(item => item.language === 'python')!.href, /python\/0.1.0a1\/ai-agents$/);
});
