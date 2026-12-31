import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, RecordValidationError } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { writeFieldSettings } from '@db3.ai/app/db/migrations';
import { App } from '@db3.ai/app/server';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';
type ListField = 'tags' | 'shortlist' | 'requiredTags' | 'disabled' | 'seeded' | 'suggested';
type Output = Partial<Record<ListField, string[]>>;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/list-fields-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	limit: number;
	defaults: { seeded: string[]; suggested: string[] };
	savedDefaults: Record<ListField, string[]>;
	cases: Array<{ id: string; input: Partial<Record<ListField, unknown>>; output: Output }>;
	legacy: Array<{ id: string; output: Output }>;
	rejected: Array<{ field: ListField; input: unknown; code: 'json' | 'coercion' | 'maxItems' }>;
	requests: Array<{ field: ListField; input: unknown; rules: string[] }>;
};

/** Declares Notes review tags using the field's normal public builder. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_list_review_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			tags: field.stringList({ column: 'review_tags', label: 'Review tags' }),
			shortlist: field.stringList({ column: 'shortlisted_tags', maxItems: fixture.limit }),
			requiredTags: field.stringList({ column: 'required_tags', required: true, maxItems: fixture.limit, truncate: false }),
			disabled: field.stringList({ column: 'disabled_tags', maxItems: 0 }),
			seeded: field.stringList({ column: 'seeded_tags', default: fixture.defaults.seeded }),
			suggested: field.stringList({ column: 'suggested_tags', default: () => [...fixture.defaults.suggested] }),
		}),
	});
}

/** Writes each sample and verifies raw request rules and failed field assignments. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	await writeFieldSettings(connection, [Review]);
	const initial = Review.create();
	assert.deepEqual(initial.tags, []);
	assert.deepEqual(initial.seeded, fixture.defaults.seeded);
	assert.deepEqual(initial.suggested, fixture.defaults.suggested);
	initial.suggested.push('changed');
	assert.deepEqual(Review.create().suggested, fixture.defaults.suggested);
	const rules = Review.validationRules();
	for (const entry of fixture.requests) {
		const result = validate({ [entry.field]: entry.input }, { [entry.field]: rules[entry.field] });
		assert.deepEqual(result.errors.map(error => error.rule), entry.rules, entry.field);
	}
	for (const entry of fixture.cases) {
		await Review.create({ ...entry.input, id: entry.id }).setDb(connection).save();
	}
	const id = fixture.cases[0].id;
	for (const failure of fixture.rejected) {
		const review = await Review.query(connection).wherePk(id).firstOrFail();
		const before = review.toJSON();
		const input = { [failure.field]: failure.input };
		if (failure.code === 'maxItems') {
			review.assign(input);
			await assert.rejects(() => review.save(), error => error instanceof RecordValidationError &&
				error.errors.some(entry => entry.field === failure.field && entry.code === failure.code));
		} else {
			assert.throws(() => review.assign(input), failure.code === 'json' ? SyntaxError : TypeError);
			assert.deepEqual(review.toJSON(), before);
		}
		assert.deepEqual((await Review.query(connection).wherePk(id).firstOrFail()).toJSON(), before);
	}
}

/** Reads every writer's storage and checks field-aware lookups, including strict legacy lists. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const { id, output } of [...fixture.cases, ...fixture.legacy]) {
			assert.deepEqual((await Review.query(connection).wherePk(id).firstOrFail()).toJSON(), {
				id, ...fixture.savedDefaults, ...output,
			}, edition + ' ' + id);
		}
		const [array, delimited, textual, empty] = fixture.cases;
		const loaded = await Review.query(connection).wherePk(textual.id).firstOrFail();
		assert.equal((await Review.query(connection).where('tags', loaded.tags).firstOrFail()).id, textual.id);
		assert.equal((await Review.query(connection).where('shortlist', delimited.input.shortlist).firstOrFail()).id, delimited.id);
		assert.deepEqual(
			(await Review.query(connection).whereIn('tags', [array.input.tags, textual.input.tags]).orderBy('id').all()).map(row => row.id),
			[array.id, textual.id],
		);
		assert.equal((await Review.query(connection).where('requiredTags', 'one,two,three').firstOrFail()).id, fixture.legacy[0].id);
		assert.equal(await Review.query(connection).wherePk(empty.id).where('tags', null).count(), 1);
		assert.equal(await Review.query(connection).wherePk(fixture.legacy[2].id).where('tags', null).count(), 0);
		assert.equal((await Review.query(connection).whereNull('tags').firstOrFail()).id, fixture.legacy[2].id);
	}
}

const databaseURL = process.env.DB3_TEST_LIST_FIELDS_URL;
test('string list fields share review input, normalization and SQL lookups', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_list_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_LIST_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
