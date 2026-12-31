import { serviceGuides } from '../client/generated/service-guides';
import { pythonPreview, pythonSection } from './python-preview';
import { archives } from '../client/tagged';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { marked, Renderer, type Tokens } from 'marked';
import { docArticles } from '../client/docs';
import { guideSubjects } from '../client/guideMap';
import { highlightCode } from '../client/codeHighlight';
import type { EditionRelease, EditionSection, EditionTopic } from '../client/editionGuideTypes';

/** A guide snapshot committed with the documentation build. */
interface GuideSource {
	source: string;
	sha256: string;
	markdown: string;
}

/** An authored Markdown heading and its body up to the next heading at that depth. */
interface MarkdownSection { title: string; body: string }

/** Forms the same heading identifiers from equivalent prose across editions. */
function slug(text: string): string {
	return text.toLowerCase().replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Hashes the exact UTF-8 guide source without recording a local file path. */
function digest(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

/** Reads headings from Markdown tokens so code samples cannot create guide sections. */
function sections(markdown: string): MarkdownSection[] {
	const items: MarkdownSection[] = [];
	let current: MarkdownSection | undefined;
	for (const token of marked.lexer(markdown)) {
		if (token.type === 'heading' && token.depth === 2) {
			current = { title: token.text, body: '' };
			items.push(current);
		} else if (current) current.body += token.raw;
	}
	return items;
}

/** Refuses to bundle private project references or local machine paths. */
function publicSource(markdown: string): boolean {
	return !/scout|\/Users\/|\.codex\//i.test(markdown);
}

/** Resolves shared contract references in native and TypeScript source paths. */
function contractId(href: string): string | undefined {
	return /(?:^|\/)contracts\/README\.md#([a-z0-9-]+)$/.exec(href)?.[1];
}

/** Limits emitted links to in-page headings, generated routes and public source URLs. */
function isPublicLink(href: string): boolean {
	return /^#[a-z0-9-]+$/.test(href) || /^\/framework\/docs\/[a-zA-Z0-9/#._%-]+$/.test(href) || /^https?:\/\/[^\s<>"']+$/.test(href);
}

/** Resolves contract links and preserves source locations as readable checkout paths. */
function publicMarkdown(source: string, sourcePath: string, contracts: ReadonlySet<string>, contractPath: string): string {
	return marked.lexer(source).map(block => {
		if (block.type === 'code') return block.raw;
		let raw = block.raw;
		marked.walkTokens([block], token => {
			if (token.type !== 'link') return;
			const link = token as Tokens.Link;
			const id = contractId(link.href);
			if (id && contracts.has(id)) {
				raw = raw.replace(link.raw, `[${link.text}](${contractPath}#${id})`);
			} else if (!isPublicLink(link.href)) {
				const path = posix.normalize(posix.join(posix.dirname(sourcePath), link.href)).replace(/^((\.\.\/)*)typescript\//, '$1');
				raw = raw.replace(link.raw, link.text + ' (`' + path.replaceAll('`', '') + '`)');
			}
		});
		return raw;
	}).join('').trim();
}

/** Escapes source text before it is inserted into generated page HTML. */
function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
}

/** Produces safe static HTML and a navigable outline from the same guide text. */
function renderGuide(markdown: string): { html: string; topics: EditionTopic[] } {
	const topics: EditionTopic[] = [];
	const used = new Map<string, number>();
	const renderer = new Renderer();
	renderer.heading = function (heading) {
		const title = heading.text.replace(/[`*]/g, '');
		const base = slug(title);
		const count = used.get(base) ?? 0;
		used.set(base, count + 1);
		const id = count ? `${base}-${count}` : base;
		const depth = heading.depth === 3 ? 2 : 3;
		topics.push({ id, title, depth });
		return `<h${depth} id="${id}">${this.parser.parseInline(heading.tokens)}</h${depth}>\n`;
	};
	renderer.link = function (link) {
		const label = this.parser.parseInline(link.tokens);
		return isPublicLink(link.href) ? `<a href="${escapeHtml(link.href)}">${label}</a>` : label;
	};
	renderer.code = ({ text, lang }) => highlightCode(text.replace(/\n$/, '') + '\n', lang) + '\n';
	renderer.html = ({ text }) => escapeHtml(text);
	renderer.image = ({ text }) => escapeHtml(text);
	return { html: marked.parse(markdown, { renderer, async: false }), topics };
}

/** Compiles the three complete guides and their edition-neutral contract references. */
export async function generateEditionGuides(root: string, generated: string): Promise<void> {
	const [registryText, typescript, snapshots, previousContracts, currentContracts] = await Promise.all([
		readFile(join(root, 'apps/framework/content/editions/sections.json'), 'utf8'),
		readFile(join(root, 'apps/framework/content/editions/typescript.md'), 'utf8'),
		readFile(join(root, 'apps/framework/content/editions/native.json'), 'utf8'),
		readFile(join(root, 'apps/framework/content/editions/contracts.md'), 'utf8'),
		readFile(join(root, 'apps/framework/content/editions/contracts-0.2.0.md'), 'utf8'),
	]);
	const registry = Object.values(JSON.parse(registryText) as Record<string, { label: string; description: string; guideHeadings: string[] }>);
	const native = JSON.parse(snapshots) as { format: number; go: GuideSource; rust: GuideSource };
	if (native.format !== 1) throw new Error('Unsupported native edition documentation snapshot.');
	const previous = [
		{ language: 'typescript', label: 'TypeScript', preview: false, guide: { source: 'apps/starter/README.md', markdown: typescript, sha256: digest(typescript) } },
		{ language: 'go', label: 'Go', preview: true, guide: native.go },
		{ language: 'rust', label: 'Rust', preview: true, guide: native.rust },
	] as const;
	const current = JSON.parse(await readFile(join(root, 'apps/framework/content/editions/guides-0.2.0.json'), 'utf8')) as Record<typeof previous[number]['language'], GuideSource>;
	const python = await readFile(join(root, 'apps/framework/content/editions/python-' + pythonPreview.version + '.md'), 'utf8');
	const sources = [
		...previous.map(({ language, label }) => ({ language, label, guide: current[language], version: '0.2.0', preview: false })),
		...previous.map(item => ({ ...item, version: '0.1.0' })),
		{ language: 'python', label: 'Python', preview: true, version: pythonPreview.version, guide: { ...pythonPreview, markdown: python } } as const,
	];
	const references: Record<string, { path: string; markdown: string }> = {};
	for (const [version, content] of Object.entries({ '0.1.0': previousContracts, '0.2.0': currentContracts })) {
		const path = '/framework/docs/edition-contracts-' + digest(content).slice(0, 12) + '.md';
		const markdown = content.replaceAll(/\/framework\/docs\/edition-contracts-[a-f0-9]+\.md/g, path);
		references[version] = { path, markdown };
	}
	const editions: EditionRelease[] = sources.map(({ language, label, preview, guide, version }) => {
		if (!publicSource(guide.markdown) || digest(guide.markdown) !== guide.sha256) throw new Error(`Invalid ${label} guide snapshot.`);
		if (language === 'python') {
			const authored = sections(guide.markdown);
			if (authored.length !== registry.length) throw new Error('Incomplete Python preview.');
			const pages = authored.map(({ title, body }, index) => {
				if (registry[index]?.label !== title) throw new Error('Unexpected Python heading ' + title);
				const { description, markdown } = pythonSection(body, index);
				return { id: slug(title), title, description, markdown, ...renderGuide(markdown) };
			});
			return { language, label, version, versionLabel: version + ' · Developer preview', source: guide.source, sha256: guide.sha256, preview, sections: pages };
		}
		const { markdown: shared, path: contractPath } = references[version];
		const sharedIds = new Set(marked.lexer(shared)
			.flatMap(token => token.type === 'heading' ? [slug(token.text)] : []));
		// Historical snapshots predate complete links. A new release must resolve every contract it cites.
		if (version !== '0.1.0') {
			marked.walkTokens(marked.lexer(guide.markdown), token => {
				if (token.type !== 'link') return;
				const anchor = contractId(token.href);
				if (anchor && !sharedIds.has(anchor)) throw new Error(`${label} ${version} references a missing contract: ${anchor}.`);
			});
		}
		const authored = sections(guide.markdown);
		const titles = authored.map(section => section.title);
		if (JSON.stringify(titles) !== JSON.stringify(registry.map(section => section.label))) throw new Error(`${label} guide sections do not match the registry.`);
		const guideSections: EditionSection[] = authored.map((section, index) => {
			const definition = registry[index]!;
			const sourceMarkdown = publicMarkdown(section.body, guide.source, sharedIds, contractPath);
			// Availability belongs to the hosted service and can change after a framework tag.
			const markdown = language === 'typescript' ? sourceMarkdown : sourceMarkdown.replace(
				'### Inspect a database queue\n',
				'### Inspect a database queue\n\n> **Cloud preview.** The hosted Cloud agent currently reads TypeScript database queues only. The following steps require a preview agent and Cloud server with native queue support. Redis workers can share jobs independently of this dashboard.\n',
			);
			const rendered = renderGuide(markdown);
			const expected = definition.guideHeadings.map(slug);
			if (JSON.stringify(rendered.topics.map(topic => topic.id).filter(id => expected.includes(id))) !== JSON.stringify(expected)) {
				throw new Error(`${label} guide topics do not match ${definition.label}.`);
			}
			return { id: slug(section.title), title: section.title, description: definition.description, markdown, ...rendered };
		});
		return {
			language, label, source: guide.source, sha256: guide.sha256, preview,
			version,
			versionLabel: version === '0.1.0' ? '0.1 Developer Preview' : 'v' + version,
			sections: guideSections,
		};
	});
	// Reuse service-owned prose and resolve every relative guide link inside the selected edition.
	for (const edition of editions) {
		for (const article of serviceGuides) {
			if (edition.language === 'python' && article.id === 'ai-server') continue;
			const authored = edition.sections.find(section => section.id === article.id);
			if (authored && edition.language === 'python') continue;
			const source = await readFile(join(root, article.sourcePath), 'utf8');
			const body = source.slice(source.indexOf('\n## ') + 1)
				.replace(/^## /gm, '### ')
				.replace(/\]\(\/framework\/docs\/([a-z0-9-]+)\)/g, '](/framework/docs/' + edition.language + '/' + edition.version + '/$1)')
				.trim();
			const preview = edition.language === 'python' && article.id.startsWith('cloud-')
				? '> Python workers currently run separately. The Python preview does not include db3 Cloud deployment.\n\n' : '';
			const samples = (article.codeSamples ?? []).filter(sample => edition.language === 'typescript' || sample.id === 'layout').map(sample =>
				'\n\n### ' + sample.title + '\n\n```' + sample.language + '\n' + sample.code.trimEnd() + '\n```').join('');
			const markdown = preview + (authored ? body + '\n\n' + authored.markdown : body) + samples;
			const page = { id: article.id, title: article.title, description: article.summary, markdown, ...renderGuide(markdown) };
			if (authored) Object.assign(authored, page);
			else edition.sections.push(page);
		}
	}
	const versions = archives.map(({ version, articles, sha256, commit }) => {
		if (!/^v\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{40}$/.test(commit) || digest(JSON.stringify(articles)) !== sha256) {
			throw new Error('Invalid TypeScript release snapshot ' + version);
		}
		return { version, ids: articles.map(article => article.id) };
	});
	const index = Object.fromEntries(docArticles.map(({ id, label }) => {
		const subjects = guideSubjects(id);
		for (const edition of editions) {
			if (edition.language === 'python' || edition.sections.some(section => section.id === id)) continue;
			const available = new Set(edition.sections.flatMap(section => [section.id, ...section.topics.map(topic => topic.id)]));
			if (!subjects.length || subjects.some(subject => !available.has(subject))) throw new Error('Missing ' + edition.label + ' mapping for ' + id);
		}
		return [id, label];
	}));
	await writeFile(join(generated, 'guide-index.ts'),
		'/** Generated navigation without the article bodies. */\nexport const guideIndex: Record<string, string> = ' + JSON.stringify(index, null, '\t')
		+ ';\nexport const versions: { version: string; ids: string[] }[] = ' + JSON.stringify(versions, null, '\t') + ';\n');
	await writeFile(join(generated, 'edition-links.ts'),
		`/** Generated edition URLs for lightweight navigation. */\nexport const guideVersions = ${JSON.stringify([...new Set(editions.filter(item => item.language !== 'python').map(item => item.version))])} as const;\nexport const editionLinks = ${JSON.stringify(editions.filter(item => item.version === editions[0]!.version || item.language === 'python').map(({ language, label, version }) => ({ language, label, version })), null, '\t')} as const;\n`);
	await writeFile(join(generated, 'edition-guides.ts'),
		`/** Generated edition guide snapshots. Run npm run docs:generate. */\nimport type { EditionRelease } from '../editionGuideTypes';\n\nexport const editionReleases: EditionRelease[] = ${JSON.stringify(editions, null, '\t')};\nexport const editionContracts: Record<string, { path: string; markdown: string }> = ${JSON.stringify(references)};\n`);
}
