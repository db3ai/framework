import { readFile, readdir } from 'node:fs/promises';
import { marked } from 'marked';
import type { DocArticle, DocContentSection } from '../client/docs';

/**
 * Read service-owned guides as data. Only the prose, inline code and navigation
 * supported by the article reader are allowed. Examples come from tested files.
 */
export async function readServiceGuides(root: URL): Promise<DocArticle[]> {
	const directory = new URL('packages/app/src/', root);
	const articles: DocArticle[] = [];
	for (const service of (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory())) {
		const folder = new URL(service.name + '/', directory);
		if (!(await readdir(folder)).includes('docs')) continue;
		const docs = new URL('docs/', folder);
		for (const file of (await readdir(docs)).sort()) {
			if (!/^[a-z0-9-]+\.md$/.test(file)) continue;
			const sourcePath = 'packages/app/src/' + service.name + '/docs/' + file;
			const id = file.slice(0, -3);
			const sections: DocContentSection[] = [];
			let title = '';
			let summary = '';
			for (const block of marked.lexer(await readFile(new URL(file, docs), 'utf8'))) {
				const section = sections.at(-1);
				if (block.type === 'space') continue;
				if (block.type === 'heading' && block.depth === 1 && !title) title = block.text;
				else if (block.type === 'heading' && block.depth === 2 && summary) {
					sections.push({ id: block.text.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title: block.text, paragraphs: [] });
				} else if (block.type === 'paragraph' && block.tokens?.[0]?.type === 'link' && section) {
					for (const token of block.tokens) {
						if (token.type === 'text' && token.raw.trim() === '·') continue;
						if (token.type !== 'link' || !token.href.startsWith('/framework/docs/')) throw new Error('Invalid link in ' + sourcePath);
						const target = token.href.slice('/framework/docs/'.length);
						(section.links ??= []).push({ label: token.text, ...(target.includes('/') ? { href: token.href } : { articleId: target }) });
					}
				} else if (block.type === 'paragraph' && block.tokens?.every(token => ['text', 'codespan'].includes(token.type))) {
					if (section) section.paragraphs.push(block.text);
					else if (title && !summary) summary = block.text;
					else throw new Error('Expected a section heading in ' + sourcePath);
				} else throw new Error('Unsupported content in ' + sourcePath + ': ' + block.raw);
			}
			if (!sections.length || sections.some(section => !section.paragraphs.length)) throw new Error('Incomplete guide ' + sourcePath);
			const article: DocArticle = {
				id, label: title, title, summary, sections, sourcePath, packageName: '@db3.ai/app/' + service.name,
				area: 'guides', group: service.name, includeSourceDocument: false,
			};
			if (id === 'add-a-service') await attachReportingExample(article, root);
			articles.push(article);
		}
	}
	return articles;
}

/** Show the same feature files the boundary checker and service test execute. */
async function attachReportingExample(article: DocArticle, root: URL): Promise<void> {
	const feature = 'packages/app/src/apps/examples/reporting/';
	article.testPath = 'packages/app/src/apps/tests/examples/ExportService.test.ts';
	article.examplePaths = ['apps/reports/manifest.json', 'apps/reports/services/exports/contract.ts',
		'apps/reports/services/exports/ExportService.ts', 'apps/reports/App.ts'].map(path => feature + path);
	const layout = [
		'apps/reports/', '\tmanifest.json', '\tApp.ts', '\tservices/exports/',
		'\t\tcontract.ts', '\t\tExportService.ts', '\t\tREADME.md', '\t\ttests/ExportService.test.ts',
	].join('\n');
	article.codeSamples = [{ id: 'layout', title: 'Suggested project layout', language: 'text', code: layout }];
	article.sections.find(section => section.id === 'give-each-file-a-predictable-home')!.codeSampleId = 'layout';
	for (const path of [...article.examplePaths, article.testPath]) {
		const title = path.replace(feature, '');
		const id = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
		const language = path.endsWith('.json') ? 'json' : 'typescript';
		article.codeSamples.push({ id, title, language, code: await readFile(new URL(path, root), 'utf8') });
		article.sections.push({ id, title, codeSampleId: id, paragraphs: path === article.testPath
			? ['This test lives in the framework checkout. It checks the example project, creates the Reports feature and calls the same service you can try here.'] : [] });
	}
}
