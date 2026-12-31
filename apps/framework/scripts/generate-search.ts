import { mkdir, writeFile } from 'node:fs/promises';
import { chunkEmbeddingText } from '@db3.ai/app/ai';
import { articleSections } from '../client/articleContent';
import { docArticles } from '../client/docs';
import { editionReleases } from '../client/editionGuides';
import { editionPages } from '../client/guideSections';
import { archives } from '../client/tagged';
import { words, type Passage } from '../client/guideSearch';

const directory = new URL('../client/generated/search/', import.meta.url);
await mkdir(directory, { recursive: true });
const cache = new Map<string, string[]>();

/** Bound long examples with db3's own AI passage splitter. Reuse identical published text across releases. */
function index(id: string, anchor: string, title: string, text: string): Passage[] {
	let terms = cache.get(text);
	if (!terms) {
		terms = chunkEmbeddingText(text || title, { maxTokens: 512, overlapTokens: 32 })
			.map(chunk => words(chunk.text).join(' '));
		cache.set(text, terms);
	}
	return terms.map(value => ({ id, anchor, title, terms: value }));
}

/** Vite fingerprints each edition separately. A query only loads the reader's current edition. */
async function save(name: string, passages: Passage[]): Promise<void> {
	await writeFile(new URL(name + '.json', directory), JSON.stringify(passages));
}

for (const { version, articles } of [{ version: 'main', articles: docArticles }, ...archives]) {
	await save('typescript-' + version, articles.flatMap(article => {
		const samples = new Map(article.codeSamples?.map(sample => [sample.id, sample.code]));
		return [
			...index(article.id, '', article.title, [article.summary, article.packageName, ...(article.keywords ?? [])].join(' ')),
			...articleSections(article).flatMap(section => index(article.id, section.id, section.title,
				[...section.paragraphs, samples.get(section.codeSampleId ?? '')].join(' '))),
		];
	}));
}

for (const release of editionReleases) {
	await save(release.language + '-' + release.version, editionPages(release).flatMap(page => {
		const parts = page.markdown.split(/^#{3,4} .+$/gm);
		if (parts.length !== page.topics.length + 1) throw new Error('Search outline mismatch for ' + page.id);
		return [
			...index(page.id, '', page.title, page.description + ' ' + parts[0]),
			...page.topics.flatMap((topic, i) => index(page.id, topic.id, topic.title, parts[i + 1]!)),
		];
	}));
}
