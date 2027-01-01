import assert from 'node:assert/strict';
import test from 'node:test';
import { editionCatalogue } from '../scripts/editionCatalogue';
import { editionReleases } from '../client/editionGuides';
import { editionLinks } from '../client/generated/edition-links';

test('every language exposes exactly its own guide snapshots, including historical previews', () => {
	assert.deepEqual(editionLinks, editionCatalogue(editionReleases));
	for (const entry of editionLinks) {
		assert.deepEqual(entry.guides.map(item => item.version),
			editionReleases.filter(item => item.language === entry.language).map(item => item.version));
	}
});

test('stable documentation from 1.0 requires all four editions and a common default', () => {
	const stable = editionLinks.map(({ language, label }) => ({ language, label, version: '1.0.0', preview: false }));
	const release = [...stable, ...editionReleases];
	assert.ok(editionCatalogue(release).every(entry => entry.version === '1.0.0'));
	assert.throws(() => editionCatalogue([...stable.slice(0, 3), ...editionReleases]), /python 1.0.0/);
	assert.throws(() => editionCatalogue(stable.map(entry => ({ ...entry, preview: entry.language === 'go' }))), /go 1.0.0/);
	assert.throws(() => editionCatalogue([...stable, ...release]), /Duplicate/);
	assert.throws(() => editionCatalogue([{ ...stable[0]!, version: '1.0.1' }, ...release]), /go 1.0.1/);
	assert.throws(() => editionCatalogue([{ ...stable[0]!, version: '1.1.0-rc.1', preview: true }, ...release]), /same default/);
});
