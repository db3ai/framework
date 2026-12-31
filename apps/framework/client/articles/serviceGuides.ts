import type { DocArticle } from '../docs';
import { serviceGuides } from '../generated/service-guides';
import { serviceExampleSources } from '../generated/service-examples';
import { frameworkAuthority } from '../generated/framework-authority';

/** Attach the exact application and test files to the service's conceptual walkthrough. */
export const serviceArticles: DocArticle[] = serviceGuides.map(article => {
	if (article.id !== 'concepts') return article;
	const source = 'packages/app/src/server/examples/createFirstServer.ts';
	const testPath = 'packages/app/src/server/tests/examples/firstApplication.test.ts';
	return {
		...article, examplePaths: [source], testPath,
		codeSamples: [
			{ id: 'server', title: source, language: 'typescript', code: serviceExampleSources.createFirstServer },
			{ id: 'test', title: testPath, language: 'typescript', code: frameworkAuthority.behaviourTestSources[testPath] },
		],
		sections: [...article.sections, {
			id: 'server', title: 'Follow a real request', paragraphs: [
				'This smaller example needs no database. Find where the application reads its greeting, where each request gets its ID and where the server closes the application.',
			], codeSampleId: 'server',
		}, {
			id: 'test', title: 'Check the response without opening a port', paragraphs: [
				'The test imports the same server shown above. It sends requests directly to the handler, checks the greeting and tries an invalid name. Follow the HTTP guide to run it in your own project.',
			], codeSampleId: 'test', links: [{ label: 'Run the HTTP example', articleId: 'create-app' }],
		}],
	};
});
