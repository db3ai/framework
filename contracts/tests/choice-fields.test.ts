import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, RecordValidationError } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { writeFieldSettings } from '@db3.ai/app/db/migrations';
import { App } from '@db3.ai/app/server';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

interface ReviewProjection {
	id: string;
	output: Record<string, unknown>;
}

interface ReviewCase extends ReviewProjection {
	input: Record<string, unknown>;
}

const fixture = JSON.parse(readFileSync(new URL('../fixtures/choice-fields-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	stages: string[];
	modes: string[];
	channels: string[];
	formats: string[];
	defaultStage: string;
	defaultDelivery: string;
	approval: { id: string; input: string };
	cases: ReviewCase[];
	rejected: Array<{ field: string; input: unknown; code: string }>;
	legacy: ReviewProjection;
	legacyNull: ReviewProjection;
	sqlDefaults: ReviewProjection;
};

/** Declares the same Notes review workflow over each edition's tables. */
function reviewModel(edition: 'typescript' | 'go' | 'rust') {
	return ActiveRecord.define({
		table: `db3_choice_review_${edition}`,
		fields: field => ({
			id: field.ulid({ primary: true }),
			stage: field.choice({
				column: 'review_stage', label: 'Review stage', index: true, choices: fixture.stages,
				caseSensitive: false, default: fixture.defaultStage, length: 24,
			}),
			mode: field.choice({ column: 'launch_mode', required: true, choices: fixture.modes, length: 16 }),
			channel: field.choice({ choices: fixture.channels, length: 16, trim: false }),
			format: field.choice({ choices: fixture.formats, length: 24, maxLength: 5 }),
			delivery: field.choice({ choices: ['Immediate', 'Digest'], length: 16, default: () => fixture.defaultDelivery }),
		}),
	});
}

/** Builds the reference schema and checks assignment, validation and the original default spelling. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	await writeFieldSettings(connection, [Review]);
	assert.equal(Review.create().stage, fixture.defaultStage);
	const rules = Review.validationRules();
	assert.ok(validate({ stage: 'Approved', mode: 'manual' }, rules).valid);
	assert.ok(validate({ stage: 'approved', mode: 'manual' }, rules).errors.some(error => error.field === 'stage' && error.rule === 'in'));
	for (const { id, input } of fixture.cases) {
		await Review.create({ id, ...input }).setDb(connection).save();
	}
	const pending = await Review.query(connection).wherePk(fixture.approval.id).firstOrFail();
	assert.equal(pending.stage, 'Pending');
	pending.stage = fixture.approval.input;
	await pending.save();
	for (const { field, input, code } of fixture.rejected) {
		const review = await Review.query(connection).wherePk(fixture.cases[0].id).firstOrFail();
		review.assign({ [field]: input });
		await assert.rejects(() => review.save(), error => error instanceof RecordValidationError &&
			error.errors.some(failure => failure.field === field && failure.code === code));
	}
}

/** Reads the same stored choices and performs field-normalized lookups in every writer's table. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const { id, output } of [...fixture.cases, fixture.legacy, fixture.legacyNull, fixture.sqlDefaults]) {
			const review = await Review.query(connection).wherePk(id).firstOrFail();
			assert.deepEqual(review.toJSON(), { id, ...output }, `${edition} ${id}`);
		}
		const approved = await Review.query(connection).where('stage', fixture.approval.input).firstOrFail();
		assert.equal(approved.id, fixture.approval.id);
		const fallback = await Review.query(connection).wherePk(fixture.cases[3].id).where('stage', null).firstOrFail();
		assert.equal(fallback.stage, 'Pending');
		const legacy = await Review.query(connection).where('format', fixture.legacy.output.format).firstOrFail();
		assert.equal(legacy.id, fixture.legacy.id);
	}
}

const databaseURL = process.env.DB3_TEST_CHOICE_FIELDS_URL;
test('choice fields keep writes, reads and query inputs consistent with their model contract', { skip: !databaseURL }, async () => {
	assert.equal(fixture.version, 1);
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_choice_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_CHOICE_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
