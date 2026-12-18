import core from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';

// The guide generator and the article reader share a closed set of local grammars.
const syntax = core.newInstance();
for (const [name, grammar] of Object.entries({ css, ini, javascript, json, markdown, plaintext, python, rust, sql, typescript, xml })) {
	syntax.registerLanguage(name, grammar);
}

syntax.registerLanguage('go', api => {
	const grammar = go(api);
	// Short examples often contain only a declaration and a qualified method call.
	grammar.contains.unshift(
		{ scope: 'operator', match: /:=/ },
		{ scope: 'title.function', match: /(?<=\.)[A-Za-z_]\w*(?=\s*\()/ },
	);
	return grammar;
});

syntax.registerLanguage('bash', api => {
	const grammar = bash(api);
	// The upstream shell grammar recognises built-ins but omits executable names used in setup guides.
	grammar.contains.unshift(
		{ scope: 'variable', match: /\b[A-Za-z_]\w*(?==)/ },
		{ scope: 'built_in', match: /(?<!\S)(?:cargo|go|git|npm|npx|node|curl|brew|docker|mariadb|(?:[\w.-]+\/)*db3-[\w-]+)(?=\s|$)/ },
		{ scope: 'attr', match: /(?<=\s)--?[A-Za-z][\w-]*/ },
	);
	return grammar;
});

syntax.registerLanguage('vue', api => {
	const grammar = xml(api);
	grammar.aliases = [];
	// Vue examples use TypeScript in script setup, with ordinary HTML and CSS outside it.
	for (const rule of grammar.contains) {
		if (rule.starts?.subLanguage === 'javascript') rule.starts.subLanguage = 'typescript';
	}
	return grammar;
});

syntax.registerAliases('shell', { languageName: 'bash' });
syntax.registerAliases(['dotenv', 'env'], { languageName: 'ini' });

/**
 * Formats a single trusted documentation sample, escaping source text even for plain output.
 * Reject unregistered labels at build time so a new language cannot silently lose its colours.
 * Encode literal at signs to protect copyable commands from email rewriting at the edge.
 */
export function highlightCode(source: string, label = 'text'): string {
	const language = label.trim().split(/\s+/, 1)[0]?.toLowerCase() || 'text';
	if (!/^[a-z0-9-]+$/.test(language) || !syntax.getLanguage(language)) {
		throw new Error(`Unsupported documentation code language: ${label}`);
	}
	const html = syntax.highlight(source, { language, ignoreIllegals: true }).value.replaceAll('@', '&#64;');
	return `<pre class="docs-code" tabindex="0"><code class="hljs language-${language}">${html}</code></pre>`;
}
