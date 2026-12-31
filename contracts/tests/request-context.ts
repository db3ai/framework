import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RequestContext } from '@db3.ai/app/server';

const values: Record<'key' | 'missing' | 'nullable' | 'seed' | 'nested' | 'loaded' | 'replacement' | 'failure', string> =
	JSON.parse(await readFile(new URL('../fixtures/request-context-v1.json', import.meta.url), 'utf8'));
const { key, missing, nullable, seed, nested, loaded, replacement, failure } = values;
const context = new RequestContext();
const other = new RequestContext();

/** Fails when a present or pending value starts a second factory. */
function duplicate(): never {
	throw new Error('The factory ran twice for one request value.');
}

let loads = 0;
assert.equal(context.active, false);
assert.equal(context.get(missing), undefined);
assert.equal(context.has(missing), false);
assert.equal(context.delete(missing), false);
assert.throws(() => context.set(key, seed), /request context/i);
for (const expected of [1, 2]) assert.equal(context.remember(key, () => ++loads), expected);

const initial = { [key]: seed, [nullable]: null };
await context.run(async () => {
	assert.equal(context.active, true);
	assert.equal(other.active, false);
	assert.equal(context.remember(key, duplicate), seed);
	assert.equal(context.has(nullable), true);
	assert.equal(context.remember(nullable, duplicate), null);
	assert.equal(context.delete(missing), false);
	await Promise.all([
		context.run(async () => {
			assert.equal(context.has(key), false);
			context.set(key, nested);
			await Promise.resolve();
			assert.equal(context.get(key), nested);
		}),
		other.run(async () => {
			assert.equal(other.has(key), false);
			await Promise.resolve();
			assert.equal(context.get(key), seed);
		}),
	]);
	assert.equal(context.get(key), seed);
	assert.equal(context.delete(key), true);
	const success = Promise.withResolvers<string>();
	const first = context.remember(key, () => success.promise);
	assert.equal(context.has(key), true);
	assert.equal(context.remember(key, duplicate), first);
	success.resolve(loaded);
	assert.equal(await first, loaded);
	assert.equal(await context.remember(key, duplicate), loaded);

	for (const change of ['retry', 'replace', 'delete'] as const) {
		context.delete(key);
		const pending = Promise.withResolvers<string>();
		const originating = context.remember(key, () => pending.promise);
		const joining = context.remember(key, duplicate);
		assert.equal(originating, joining);
		if (change === 'replace') context.set(key, replacement);
		if (change === 'delete') assert.equal(context.delete(key), true);
		if (change === 'delete') {
			pending.resolve(loaded);
			assert.deepEqual(await Promise.all([originating, joining]), [loaded, loaded]);
		} else {
			pending.reject(new Error(failure));
			assert.deepEqual((await Promise.allSettled([originating, joining])).map(result =>
				result.status === 'rejected' ? result.reason.message : result.value), [failure, failure]);
		}
		if (change === 'replace') assert.equal(context.remember(key, duplicate), replacement);
		else {
			assert.equal(context.has(key), false);
			assert.equal(context.remember(key, () => loaded), loaded);
		}
	}
}, initial);
assert.equal(initial[key], seed);
assert.equal(context.active, false);
assert.equal(context.get(key), undefined);
console.log('TypeScript request values, coalescing, retry and replacement passed.');
