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
type EmailField = 'contact' | 'backup' | 'casePreserving' | 'verbatim' | 'limited' | 'seeded' | 'suggested';
type Values = Partial<Record<EmailField, string | null>>;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/email-fields-v1.json', import.meta.url), 'utf8')) as {
	limitedWidth: number;
	limitedMaximum: number;
	defaults: { seeded: string; suggested: string };
	savedDefaults: Values;
	longAddress: { id: string; local: string; repeat: number; suffix: string };
	cases: Array<{ id: string; input: Partial<Record<EmailField, unknown>>; output: Values }>;
	legacy: Array<{ id: string; output: Values }>;
	rejected: Array<{ field: EmailField; input: unknown; code: 'required' | 'email' | 'maxLength' | 'coercion' }>;
	requests: Array<{ field: EmailField; input: unknown; rules: string[] }>;
	lookups: Array<{ field: EmailField; input: unknown; ids: string[] }>;
};
const longAddress = fixture.longAddress.local.repeat(fixture.longAddress.repeat) + fixture.longAddress.suffix;

/** Binds Notes review contacts to the schema produced by one edition. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_email_review_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			contact: field.email({ column: 'contact_email', label: 'Review contact', required: true }),
			backup: field.email({ column: 'backup_email', maxLength: 90 }),
			casePreserving: field.email({ column: 'case_email', length: 40, lowercase: false }),
			verbatim: field.email({ column: 'verbatim_email', trim: false, lowercase: false }),
			limited: field.email({
				column: 'limited_email', length: fixture.limitedWidth, maxLength: fixture.limitedMaximum, required: true,
			}),
			seeded: field.email({ column: 'seeded_email', default: fixture.defaults.seeded }),
			suggested: field.email({ column: 'suggested_email', default: () => fixture.defaults.suggested }),
		}),
	});
}

/** Exercises raw request checks and independent write constraints on the pinned model. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	await writeFieldSettings(connection, [Review]);
	const initial = Review.create().toJSON();
	for (const [name, value] of Object.entries(fixture.savedDefaults)) {
		assert.equal(initial[name], value);
	}
	const rules = Review.validationRules();
	for (const entry of [...fixture.requests, { field: 'contact' as const, input: longAddress, rules: ['email'] }]) {
		const result = validate({ [entry.field]: entry.input }, { [entry.field]: rules[entry.field] });
		assert.deepEqual(result.errors.map(error => error.rule), entry.rules, entry.field + ' ' + JSON.stringify(entry.input));
	}
	for (const entry of fixture.cases) {
		const review = Review.create({ ...entry.input, id: entry.id }).setDb(connection);
		if (entry.id === fixture.longAddress.id) review.contact = longAddress;
		await review.save();
	}
	const id = fixture.cases[0].id;
	for (const rejection of fixture.rejected) {
		const review = await Review.query(connection).wherePk(id).firstOrFail();
		const before = review.toJSON();
		const input = { [rejection.field]: rejection.input };
		if (rejection.code === 'coercion') {
			assert.throws(() => review.assign(input), TypeError);
			assert.deepEqual(review.toJSON(), before);
		} else {
			review.assign(input);
			await assert.rejects(() => review.save(), error => error instanceof RecordValidationError &&
				error.errors.some(item => item.field === rejection.field && item.code === rejection.code));
		}
		assert.deepEqual((await Review.query(connection).wherePk(id).firstOrFail()).toJSON(), before);
	}
}

/** Loads exact addresses and compares model-aware matching across the source tables. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const entry of [...fixture.cases, ...fixture.legacy]) {
			const review = await Review.query(connection).wherePk(entry.id).firstOrFail();
			const expected = { id: entry.id, ...fixture.savedDefaults, ...entry.output };
			if (entry.id === fixture.longAddress.id) expected.contact = longAddress.toLowerCase();
			assert.deepEqual(review.toJSON(), expected, edition + ' ' + entry.id);
		}
		for (const lookup of fixture.lookups) {
			const rows = await Review.query(connection).where(lookup.field, lookup.input).orderBy('id').all();
			assert.deepEqual(rows.map(row => row.id), lookup.ids, edition + ' ' + lookup.field);
		}
		const [first, second] = fixture.cases;
		const loaded = await Review.query(connection).wherePk(first.id).firstOrFail();
		const rows = await Review.query(connection).whereIn('contact', [loaded.contact, second.input.contact]).orderBy('id').all();
		assert.deepEqual(rows.map(row => row.id), [first.id, second.id]);
		assert.equal((await Review.query(connection).whereNull('seeded').orderBy('id').firstOrFail()).id, second.id);
	}
}

const databaseURL = process.env.DB3_TEST_EMAIL_FIELDS_URL;
test('email model fields preserve review contacts across writes and lookups', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_email_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_EMAIL_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
