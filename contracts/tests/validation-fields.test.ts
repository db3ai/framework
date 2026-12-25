import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, RecordValidationError } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import type { Knex } from 'knex';

const editions = ['typescript', 'go', 'rust'] as const;
type Edition = typeof editions[number];
type Failure = { field: string; code: string };
const fixture = JSON.parse(readFileSync(new URL('../fixtures/validation-fields-v1.json', import.meta.url), 'utf8')) as {
	titleLimit: number;
	scoreLimit: number;
	legacy: { id: string; title: string; score: number; contact: string; reference: string; utcTime: string };
	nullable: { id: string };
	repair: { title: string; score: number; contactInput: string; contact: string };
	failures: Failure[];
	missing: Failure[];
};

/** Declares the current Notes review rules for any producer's older schema. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_validation_reviews_' + edition,
		fields: field => ({
			id: field.ulid(),
			marker: field.string({ length: 64, required: true }),
			title: field.string({ length: 64, maxLength: fixture.titleLimit, required: true }),
			score: field.integer({ column: 'review_score', max: fixture.scoreLimit, required: true }),
			contact: field.email({ length: 64 }),
			reference: field.ulid({ column: 'note_ref', primary: false, required: false }),
			updatedAt: field.timestamp({ column: 'updated_at', precision: 3, auto: 'update' }),
		}),
	});
}

/** Compares model errors without including rejected field values. */
function failures(errors: ReturnType<ActiveRecord['getErrors']>): Array<{ field: string; code?: string }> {
	return errors.map(({ field, code }) => ({ field, code }));
}

/** Requires an atomic validation rejection with the expected field scope. */
async function rejectFields(run: () => Promise<unknown>, expected: Failure[]): Promise<void> {
	await assert.rejects(run, error => {
		assert.ok(error instanceof RecordValidationError);
		assert.deepEqual(failures(error.errors), expected);
		return true;
	});
}

/** Exercises full saves, projected saves, bulk patches and explicitly repaired values. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	const lookup = () => Review.query(connection).wherePk(fixture.legacy.id);
	const full = await lookup().firstOrFail();
	assert.equal(await full.validate(), false);
	assert.deepEqual(failures(full.getErrors()), fixture.failures);
	await rejectFields(() => full.save(), fixture.failures);
	full.marker = 'pending';
	assert.equal(await full.validate({ onlyDirty: true }), true);
	assert.deepEqual(full.getErrors(), []);
	await rejectFields(() => full.save(), fixture.failures);
	assert.equal(full.marker, 'pending');
	assert.equal(full.updatedAt?.toISOString(), fixture.legacy.utcTime);
	assert.equal((await lookup().firstOrFail()).marker, 'legacy');

	const missingIdentity = await lookup().select('marker').firstOrFail();
	missingIdentity.marker = 'unidentified';
	await rejectFields(() => missingIdentity.save(), [{ field: 'id', code: 'required' }]);

	const partial = await lookup().select('id', 'marker').firstOrFail();
	assert.equal(await partial.validate(), true);
	partial.marker = 'projected';
	await partial.save();
	const stored = await lookup().firstOrFail();
	assert.equal(stored.title, fixture.legacy.title);
	assert.equal(stored.reference, fixture.legacy.reference);
	partial.title = fixture.legacy.title;
	await rejectFields(() => partial.save(), fixture.failures.slice(0, 1));
	partial.title = fixture.repair.title;
	await partial.save();

	assert.equal(await lookup().patch({ marker: 'patched' }), 1);
	await rejectFields(() => lookup().patch({
		marker: 'rejected', title: fixture.legacy.title, score: fixture.legacy.score, contact: fixture.legacy.contact,
	}), fixture.failures);
	const repaired = await lookup().firstOrFail();
	assert.equal(repaired.marker, 'patched');
	assert.equal(repaired.title, fixture.repair.title);
	assert.equal(repaired.score, fixture.legacy.score);
	assert.equal(repaired.contact, fixture.legacy.contact);
	await rejectFields(() => repaired.save(), fixture.failures.slice(1));
	repaired.assign({ marker: 'reviewed', score: fixture.repair.score, contact: fixture.repair.contactInput });
	await repaired.save();

	const needsScore = Review.query(connection).wherePk(fixture.nullable.id);
	const storedNull = await needsScore.firstOrFail();
	await rejectFields(() => storedNull.save(), fixture.missing);
	const projectedNull = await needsScore.select('id', 'marker').firstOrFail();
	projectedNull.marker = 'missing reviewed';
	await projectedNull.save();
	await rejectFields(
		() => Review.query(connection).wherePk(fixture.nullable.id).patch({ score: null }),
		fixture.missing,
	);
}

/** Confirms every producer's repaired values and the difference between missing and SQL NULL. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const Review = reviewModel(edition);
		const repaired = await Review.query(connection).wherePk(fixture.legacy.id).firstOrFail();
		assert.equal(await repaired.validate(), true, edition);
		assert.equal(repaired.marker, 'reviewed', edition);
		assert.equal(repaired.contact, fixture.repair.contact, edition);
		const nullable = await Review.query(connection).wherePk(fixture.nullable.id).firstOrFail();
		assert.equal(await nullable.validate(), false, edition);
		assert.deepEqual(failures(nullable.getErrors()), fixture.missing, edition);
		assert.equal(nullable.marker, 'missing reviewed', edition);
	}
}

const databaseURL = process.env.DB3_TEST_VALIDATION_FIELDS_URL;
test('TypeScript validates loaded Notes fields and scoped updates', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_validation_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	try {
		const phase = process.env.DB3_TEST_VALIDATION_FIELDS_PHASE;
		if (phase === 'write') await writeReviews(db());
		else if (phase === 'read') await readReviews(db());
		else assert.fail('Expected an explicit test phase');
	} finally {
		await destroyDatabase();
	}
});
