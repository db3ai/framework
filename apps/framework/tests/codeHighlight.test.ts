import assert from 'node:assert/strict';
import test from 'node:test';
import { marked } from 'marked';
import { highlightCode } from '../client/codeHighlight';
import { docArticles } from '../client/docs';
import { editionReleases } from '../client/editionGuides';

/** Strip the formatter's tags before decoding entities once, as a browser would. */
function displayedSource(html: string): string {
	return html.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
		.replaceAll('&#x27;', "'").replaceAll('&#39;', "'").replaceAll('&quot;', '"')
		.replaceAll('&#64;', '@').replaceAll('&amp;', '&');
}

/** Require real syntax tokens without changing the text available to copy. */
function checkSample(source: string, language = 'text'): string {
	const html = highlightCode(source, language);
	assert.equal(displayedSource(html), source);
	if (['text', 'txt'].includes(language)) assert.doesNotMatch(html, /<span/);
	else assert.match(html, /<span class="hljs-/, `No syntax tokens in ${language}: ${source.slice(0, 80)}`);
	return html;
}

test('all article examples and tested outputs have matching local grammars', () => {
	for (const article of docArticles) {
		for (const sample of article.codeSamples ?? []) {
			checkSample(sample.code, sample.language);
			if (sample.output) checkSample(sample.output, sample.outputLanguage);
		}
	}
});

test('every edition renders the language on each fence, including mixed-language pages', () => {
	for (const release of editionReleases) {
		for (const section of release.sections) {
			const expected: string[] = [];
			marked.walkTokens(marked.lexer(section.markdown), token => {
				if (token.type === 'code') expected.push(checkSample(token.text.replace(/\n$/, '') + '\n', token.lang));
			});
			assert.deepEqual(section.html.match(/<pre\b[^>]*>[\s\S]*?<\/pre>/g) ?? [], expected, `${release.language}/${section.id}`);
		}
	}
});

test('commands, method calls, Rust bindings and Vue scripts use their own syntax', () => {
	assert.match(highlightCode('go get example.test/package@v0.1.0', 'sh'), /hljs-built_in">go<\/span> get example.test\/package&#64;v0.1.0/);
	assert.match(highlightCode('result := db.Read(ctx)', 'go'), /hljs-title function_">Read</);
	assert.match(highlightCode('let x = 42;', 'rust'), /hljs-keyword">let</);
	assert.match(highlightCode('db3-app = { tag = "v0.1.0" }', 'toml'), /hljs-attr">db3-app</);
	assert.match(highlightCode('DB_HOST=localhost', 'dotenv'), /hljs-attr">DB_HOST</);
	const vue = highlightCode('<script setup lang="ts">const x: number = 42;</script><template>{{ x }}</template>', 'vue');
	assert.match(vue, /language-typescript/);
	assert.match(vue, /hljs-name">template</);
});

test('code cannot inject markup and unsupported languages fail the build', () => {
	const unsafe = '</code></pre><img src=x onerror="alert(1)"> &lt;script&gt;';
	for (const language of ['text', 'ts', 'html', 'vue', 'bash', 'rust', 'go']) {
		const html = highlightCode(unsafe, language);
		assert.doesNotMatch(html, /<img/);
		assert.equal(displayedSource(html), unsafe);
	}
	assert.throws(() => highlightCode('x', 'unknown'), /Unsupported/);
	assert.throws(() => highlightCode('x', 'ts"><img'), /Unsupported/);
});
