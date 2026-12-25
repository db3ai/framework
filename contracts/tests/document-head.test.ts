import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { renderDocumentHead, type DocumentHead } from '@db3.ai/app/ssr';

/** Cross-edition metadata, URL and structured data expectations. */
interface HeadCase {
	head: DocumentHead;
	contains: string[];
	excludes: string[];
	structuredData: { headline: string };
}

test('renders the shared document head fixture', () => {
	const fixture = JSON.parse(readFileSync(new URL('../fixtures/document-head-v1.json', import.meta.url), 'utf8')) as HeadCase;
	const rendered = renderDocumentHead(fixture.head);
	for (const expected of fixture.contains) assert.ok(rendered.includes(expected), expected);
	for (const excluded of fixture.excludes) assert.ok(!rendered.includes(excluded), excluded);
	const structured = rendered.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
	assert.ok(structured);
	assert.deepEqual(JSON.parse(structured[1]!), fixture.structuredData);
});
