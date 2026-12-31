import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, RecordValidationError } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import type { Knex } from 'knex';

const editions = ['typescript', 'go', 'rust'] as const;
type Edition = typeof editions[number];
const fixture = JSON.parse(readFileSync(new URL('../fixtures/timestamp-fields-v1.json', import.meta.url), 'utf8')) as {
	cases: Array<{ marker: string; input: string; utc: string; whole: string }>;
	invalid: unknown[];
	defaults: { literalInput: string; literal: string; factory: string };
	legacy: { id: string; clock: string; input: string; sql: string };
};

/** Declares Notes time fields against each writer's schema. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_timestamp_review_' + edition,
		fields: field => ({
			id: field.ulid(),
			marker: field.string({ length: 64, required: true, unique: true }),
			published: field.timestamp({ column: 'published_at', precision: 3, required: true }),
			whole: field.timestamp({ column: 'whole_at' }),
			fine: field.timestamp({ column: 'fine_at', precision: 6 }),
			legacy: field.timestamp({ column: 'legacy_at' }),
			literal: field.timestamp({ column: 'literal_at', precision: 3, default: fixture.defaults.literalInput }),
			factory: field.timestamp({ column: 'factory_at', precision: 3, default: () => new Date(fixture.defaults.factory) }),
			created: field.timestamp({ column: 'created_at', precision: 3, auto: 'create', required: true }),
			updated: field.timestamp({ column: 'updated_at', precision: 3, auto: 'update' }),
			touched: field.timestamp({ column: 'touched_at', precision: 3, auto: 'both', required: true }),
		}),
	});
}

/** Writes accepted forms, confirms automatic phases and rejects invalid assignments. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	const reused = Review.create().toJSON();
	assert.equal(reused.literal, fixture.defaults.literal);
	assert.equal(reused.factory, fixture.defaults.factory);
	assert.deepEqual(Review.validationRules().published, ['required']);
	for (const entry of fixture.cases) {
		const record = Review.create({
			marker: entry.marker, published: entry.input, whole: entry.input, fine: entry.input, updated: fixture.legacy.input,
		}).setDb(connection);
		assert.equal(record.published?.toISOString(), entry.utc);
		assert.equal(record.whole?.toISOString(), entry.utc);
		assert.equal(record.created, null);
		if (entry.marker === 'calendar') record.literal = null;
		await record.save();
		assert.equal(record.updated?.toISOString(), fixture.legacy.clock);
		assert.ok(record.created && record.touched);
		const loaded = await Review.query(connection).where('marker', entry.marker).firstOrFail();
		assert.equal(loaded.whole?.toISOString(), entry.whole);
		const created = loaded.created?.toISOString();
		await loaded.save();
		assert.equal(loaded.created?.toISOString(), created);
		assert.notEqual(loaded.updated?.toISOString(), fixture.legacy.clock);
	}

	for (const value of fixture.invalid) {
		const invalid = Review.create({ marker: 'invalid', published: value, whole: value }).setDb(connection);
		assert.equal(invalid.whole, null);
		await assert.rejects(() => invalid.save(), error => error instanceof RecordValidationError &&
			error.errors.some(failure => failure.field === 'published' && failure.code === 'required'));
	}
	const [first, second] = fixture.cases;
	const conflict = Review.create({ marker: first.marker, published: first.input }).setDb(connection);
	await assert.rejects(() => conflict.save(), { code: 'ER_DUP_ENTRY' });
	assert.equal(conflict.created, null);
	assert.equal(conflict.touched, null);
	assert.equal(conflict.published?.toISOString(), first.utc);

	const loaded = await Review.query(connection).where('marker', second.marker).firstOrFail();
	const before = loaded.toJSON();
	loaded.marker = first.marker;
	await assert.rejects(() => loaded.save(), { code: 'ER_DUP_ENTRY' });
	assert.deepEqual(loaded.toJSON(), { ...before, marker: first.marker });
}

/** Reads exact dates and SQL NULL through every edition's field-aware predicates. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const Review = reviewModel(edition);
		for (const entry of fixture.cases) {
			const loaded = await Review.query(connection).where('published', entry.input).firstOrFail();
			assert.equal(loaded.marker, entry.marker, edition);
			assert.equal(loaded.published?.toISOString(), entry.utc, edition);
			assert.equal(loaded.whole?.toISOString(), entry.whole, edition);
			assert.equal(loaded.fine?.toISOString(), entry.utc, edition);
			assert.equal(loaded.literal?.toISOString(), fixture.defaults.literal, edition);
		}
		const cleared = await Review.query(connection).whereNull('literal').firstOrFail();
		assert.equal(cleared.marker, 'calendar', edition);
		const legacy = await Review.query(connection).where('legacy', fixture.legacy.input).firstOrFail();
		assert.equal(legacy.id, fixture.legacy.id, edition);
		assert.equal(legacy.legacy?.toISOString(), fixture.legacy.clock, edition);
		assert.equal(legacy.factory?.toISOString(), fixture.defaults.factory, edition);
		if (edition === 'typescript') {
			const changed = await Review.query(connection).where('legacy', fixture.legacy.input).patch({ marker: 'reviewed' });
			assert.equal(changed, 1);
			const reviewed = await Review.query(connection).where('marker', 'reviewed').firstOrFail();
			assert.equal(reviewed.created?.toISOString(), fixture.legacy.clock);
			assert.ok(reviewed.updated && reviewed.touched && reviewed.touched.toISOString() !== fixture.legacy.clock);
		}
	}
}

const databaseURL = process.env.DB3_TEST_TIMESTAMP_FIELDS_URL;
test('TypeScript shares UTC model fields and their persistence lifecycle', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_timestamp_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	try {
		const phase = process.env.DB3_TEST_TIMESTAMP_FIELDS_PHASE;
		if (phase === 'write') await writeReviews(db());
		else if (phase === 'read') await readReviews(db());
		else assert.fail('Expected an explicit test phase');
	} finally {
		await destroyDatabase();
	}
});
