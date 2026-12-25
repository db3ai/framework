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
type TextField = 'title' | 'body' | 'verbatim' | 'seeded' | 'suggested' | 'draft' | 'report' | 'emptyOnly';
type Values = Partial<Record<TextField, string | null>>;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/text-fields-v1.json', import.meta.url), 'utf8')) as {
	titleLength: number;
	titleLimit: number;
	bodyLimit: number;
	defaults: { seeded: string; suggested: string; draft: string };
	savedDefaults: Values;
	largeText: { id: string; unit: string; count: number };
	cases: Array<{ id: string; input: Partial<Record<TextField, unknown>>; output: Values }>;
	legacy: Array<{ id: string; output: Values }>;
	rejected: Array<{ field: TextField; input: unknown; code: 'required' | 'maxLength' | 'coercion' }>;
	requests: Array<{ field: TextField; input: unknown; rules: string[] }>;
	lookups: Array<{ field: TextField; input: unknown; ids: string[] }>;
};
const longReport = fixture.largeText.unit.repeat(fixture.largeText.count);

/** Declares Notes review text with separate storage, request, and default policies. */
function reviewModel(edition: Edition, seededLimit?: number) {
	return ActiveRecord.define({
		table: 'db3_text_review_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			title: field.string({ column: 'review_title', label: 'Review title', length: fixture.titleLength, maxLength: fixture.titleLimit, required: true }),
			body: field.text({ column: 'review_body', maxLength: fixture.bodyLimit, required: true }),
			verbatim: field.longText({ column: 'quote_text', trim: false }),
			seeded: field.string({ column: 'seeded_label', length: 36, maxLength: seededLimit, default: fixture.defaults.seeded }),
			suggested: field.string({ column: 'suggested_label', length: 40, default: () => fixture.defaults.suggested }),
			draft: field.text({ column: 'draft_body', default: fixture.defaults.draft }),
			report: field.longText({ column: 'report_body' }),
			emptyOnly: field.string({ column: 'empty_label', length: 0 }),
		}),
	});
}

/** Writes through the pinned model and tests each validation boundary. */
async function writeReviews(connection: Knex): Promise<void> {
	const Strict = reviewModel('typescript', fixture.defaults.seeded.length - 1);
	await new Database(connection).install(Strict);
	await assert.rejects(() => Strict.create({ title: 'Notes', body: 'Review' }).setDb(connection).save(),
		error => error instanceof RecordValidationError && error.errors.some(item => item.field === 'seeded' && item.code === 'maxLength'));
	const Review = reviewModel('typescript');
	await writeFieldSettings(connection, [Review]);
	const initial = Review.create().toJSON();
	for (const [field, value] of Object.entries(fixture.savedDefaults)) {
		assert.equal(initial[field], value);
	}
	const rules = Review.validationRules();
	for (const entry of fixture.requests) {
		const result = validate({ [entry.field]: entry.input }, { [entry.field]: rules[entry.field] });
		assert.deepEqual(result.errors.map(error => error.rule), entry.rules, entry.field + ' ' + JSON.stringify(entry.input));
	}
	for (const entry of fixture.cases) {
		const review = Review.create({ ...entry.input, id: entry.id }).setDb(connection);
		if (entry.id === fixture.largeText.id) review.report = longReport;
		await review.save();
	}
	const id = fixture.cases[0].id;
	for (const rejection of fixture.rejected) {
		const record = await Review.query(connection).wherePk(id).firstOrFail();
		const before = record.toJSON();
		const input = { [rejection.field]: rejection.input };
		if (rejection.code === 'coercion') {
			assert.throws(() => record.assign(input), TypeError);
			assert.deepEqual(record.toJSON(), before);
		} else {
			record.assign(input);
			await assert.rejects(() => record.save(), error => error instanceof RecordValidationError &&
				error.errors.some(entry => entry.field === rejection.field && entry.code === rejection.code));
		}
		assert.deepEqual((await Review.query(connection).wherePk(id).firstOrFail()).toJSON(), before);
	}
}

/** Reads every producer's text and verifies normal and legacy predicates. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const entry of [...fixture.cases, ...fixture.legacy]) {
			const row = await Review.query(connection).wherePk(entry.id).firstOrFail();
			const expected = { ...fixture.savedDefaults, ...entry.output };
			if (entry.id === fixture.largeText.id) expected.report = longReport;
			const actual = row.toJSON();
			for (const [field, value] of Object.entries(expected)) {
				assert.ok(actual[field] === value, edition + ' ' + entry.id + ' ' + field);
			}
		}
		for (const lookup of fixture.lookups) {
			const rows = await Review.query(connection).where(lookup.field, lookup.input).orderBy('id').all();
			assert.deepEqual(rows.map(row => row.id), lookup.ids, edition + ' ' + lookup.field);
		}
		const [first, second] = fixture.cases;
		const loaded = await Review.query(connection).wherePk(first.id).firstOrFail();
		const rows = await Review.query(connection).whereIn('title', [loaded.title, second.input.title]).orderBy('id').all();
		assert.deepEqual(rows.map(row => row.id), [first.id, second.id]);
		assert.equal((await Review.query(connection).whereNull('seeded').orderBy('id').firstOrFail()).id, second.id);
	}
}

const databaseURL = process.env.DB3_TEST_TEXT_FIELDS_URL;
test('string and long-text fields preserve Notes review input, stored text and SQL lookups', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_text_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_TEXT_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
