import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseViewLink, viewLink } from '@db3.ai/app/views';

/** Runs the portable link cases against the public TypeScript view API. */
test('shared view links', () => {
	const fixtures = JSON.parse(readFileSync(new URL('../fixtures/view-links-v1.json', import.meta.url), 'utf8'));
	for (const { href, ...expected } of fixtures) {
		assert.deepEqual(parseViewLink(href), expected.kind ? expected : null, href);
		if (expected.kind) assert.equal(viewLink(expected), href.trim());
	}
});
