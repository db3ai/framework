import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
	AI_HOSTED_TOOL_PRICING_USD, AI_IMAGE_MODEL_PRICING, AI_MODEL_PRICING, calculateAIImageRequestCostUSD, calculateAIRequestCostUSD,
} from '../packages/app/src/ai/modelPricing.ts';

const [go, rust, mode = '--check'] = process.argv.slice(2);
assert.ok(go && rust && ['--check', '--write'].includes(mode), 'Supply both native checkouts and --check or --write.');

const rates = { models: AI_MODEL_PRICING, images: AI_IMAGE_MODEL_PRICING, hostedTools: AI_HOSTED_TOOL_PRICING_USD };
const digest = createHash('sha256').update(JSON.stringify(rates)).digest('hex').slice(0, 16);
const snapshot = JSON.stringify({
	version: `db3-openai-${digest}`,
	source: 'TypeScript packages/app/src/ai/modelPricing.ts',
	...rates,
}, null, '\t') + '\n';

const examples = JSON.parse(await readFile(new URL('fixtures/provider-pricing-v1.json', import.meta.url), 'utf8'));
for (const { name, model, usage, asOf = '2026-12-12T00:00:00Z', image, costUSD } of examples) {
	const price = image ? calculateAIImageRequestCostUSD(model, usage) : calculateAIRequestCostUSD(model, usage, new Date(asOf));
	assert.equal(price, costUSD, name);
}

for (const path of [resolve(go, 'ai/pinned-pricing.json'), resolve(rust, 'packages/app/src/ai/pinned-pricing.json')]) {
	if (mode === '--write') {
		await writeFile(path, snapshot);
	} else {
		assert.equal(await readFile(path, 'utf8'), snapshot, `${path} differs from the pinned TypeScript pricing. Generate both native assets together.`);
	}
}
