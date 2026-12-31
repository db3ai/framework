import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, RecordValidationError } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { writeFieldSettings } from '@db3.ai/app/db/migrations';
import { App } from '@db3.ai/app/server';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';
type Projection = { id: string; output: Record<string, unknown> };
type ReviewCase = Projection & { input: Record<string, unknown>; largeReport?: boolean };
const documentFields = ['settings', 'outcome', 'checkpoint', 'report'];

const fixture = JSON.parse(readFileSync(new URL('../fixtures/json-fields-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	defaults: { settings: { enabled: boolean; tags: string[] }; checkpoint: unknown; report: string };
	updatedSettings: { enabled: boolean; tags: string[] };
	largeReport: { unit: string; repeat: number };
	cases: ReviewCase[];
	rejected: Array<{ field: string; input: unknown; code: string }>;
	legacy: Projection;
	invalidLegacy: { id: string };
	documentLookup: {
		id: string; legacy: string; legacyReordered: string; legacySpaced: string;
		input: string; equivalent: string; reordered: string;
		decodedID: string; decodedInput: Record<string, unknown>;
	};
};
const largeReport = { evidence: fixture.largeReport.unit.repeat(fixture.largeReport.repeat) };

/** Defines the same review payload with native and text-backed JSON storage. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: `db3_json_reviews_${edition}`,
		fields: field => ({
			id: field.ulid({ primary: true }),
			settings: field.json<unknown>({ column: 'settings_doc', required: true, default: fixture.defaults.settings }),
			outcome: field.jsonString<unknown>({ column: 'review_result' }),
			checkpoint: field.jsonText<unknown>({ column: 'checkpoint_doc', default: () => fixture.defaults.checkpoint }),
			report: field.jsonLongText<unknown>({ column: 'report_doc', default: fixture.defaults.report }),
		}),
	});
}

/** Writes the fixture and exercises independent defaults, nested edits and failed assignments. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	await writeFieldSettings(connection, [Review]);
	const [initial, ...remaining] = fixture.cases;
	const first = Review.create({ ...initial.input, id: initial.id }).setDb(connection);
	const independent = Review.create();
	assert.deepEqual(first.settings, fixture.defaults.settings);
	await first.save();
	const state = first.settings as typeof fixture.updatedSettings;
	state.enabled = fixture.updatedSettings.enabled;
	state.tags.push(...fixture.updatedSettings.tags);
	await first.save();
	assert.deepEqual(independent.settings, fixture.defaults.settings);
	for (const entry of remaining) {
		const record = Review.create({ ...entry.input, id: entry.id }).setDb(connection);
		if (entry.largeReport) record.report = largeReport;
		await record.save();
	}
	const lookup = fixture.documentLookup;
	const lookupValues = Object.fromEntries(documentFields.map(field => [field, lookup.input]));
	await Review.create({ id: lookup.id, ...lookupValues }).setDb(connection).save();
	const decodedValues = Object.fromEntries(documentFields.map(field => [field, lookup.decodedInput]));
	await Review.create({ id: lookup.decodedID, ...decodedValues }).setDb(connection).save();
	for (const { field, input, code } of fixture.rejected) {
		const record = await Review.query(connection).wherePk(initial.id).firstOrFail();
		if (code === 'json') {
			const prior = record.toJSON();
			assert.throws(() => record.assign({ [field]: input }), SyntaxError);
			assert.deepEqual(record.toJSON(), prior);
		} else {
			record.assign({ [field]: input });
			await assert.rejects(() => record.save(), error => error instanceof RecordValidationError &&
				error.errors.some(failure => failure.field === field && failure.code === code));
		}
	}
}

/** Checks every producer's public projection and ordinary field-aware predicates. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const entry of [...fixture.cases, fixture.legacy]) {
			const record = await Review.query(connection).wherePk(entry.id).firstOrFail();
			const expected = { id: entry.id, ...entry.output };
			if ('largeReport' in entry && entry.largeReport) Object.assign(expected, { report: largeReport });
			assert.deepEqual(record.toJSON(), expected, `${edition} ${entry.id}`);
		}
		assert.equal((await Review.query(connection).where('outcome', fixture.cases[0].input.outcome).firstOrFail()).id, fixture.cases[0].id);
		assert.equal((await Review.query(connection).where('outcome', '"accepted"').firstOrFail()).id, fixture.cases[1].id);
		assert.equal((await Review.query(connection).where('outcome', false).firstOrFail()).id, fixture.cases[2].id);
		const projected = await Review.query(connection).select('outcome').wherePk(fixture.cases[1].id).all();
		assert.deepEqual(projected.map(record => record.outcome), ['accepted']);
		const raw = await Review.query(connection).select('outcome').wherePk(fixture.cases[1].id).toKnex();
		assert.deepEqual(raw, await connection(Review.table).select('review_result').where('id', fixture.cases[1].id));
		const sqlNull = await Review.query(connection).wherePk(fixture.cases[1].id).where('checkpoint', 'null').firstOrFail();
		assert.deepEqual(sqlNull.checkpoint, fixture.defaults.checkpoint);
		assert.equal(await Review.query(connection).wherePk(fixture.legacy.id).where('outcome', '=', null).count(), 0);
		assert.equal(await Review.query(connection).wherePk(fixture.legacy.id).where('outcome', '<>', null).count(), 1);
		const lookup = fixture.documentLookup;
		const original = await Review.query(connection).wherePk(lookup.id).firstOrFail();
		const reordered = await Review.query(connection).wherePk(lookup.legacyReordered).firstOrFail();
		const decoded = await Review.query(connection).wherePk(lookup.decodedID).firstOrFail();
		for (const field of documentFields) {
			const rows = await Review.query(connection).select('id').where(field, lookup.equivalent).orderBy('id').all();
			assert.deepEqual(rows.map(row => row.id), [lookup.id, lookup.legacy], edition + ' ' + field + ' text equality');
			const sameOrder = await Review.query(connection).select('id').whereIn(field, [lookup.input, lookup.reordered]).orderBy('id').all();
			assert.deepEqual(sameOrder.map(row => row.id), [lookup.id, lookup.legacy, lookup.legacyReordered]);
			assert.equal(await Review.query(connection).wherePk(lookup.legacySpaced).where(field, lookup.input).count(), 0);
			const loadedMatches = await Review.query(connection).select('id').where(field, Reflect.get(original, field)).orderBy('id').all();
			assert.deepEqual(loadedMatches.map(row => row.id), [lookup.id, lookup.legacy]);
			const loadedMembership = await Review.query(connection).select('id').whereIn(field, [
				Reflect.get(original, field), Reflect.get(reordered, field), Reflect.get(decoded, field),
			]).orderBy('id').all();
			assert.deepEqual(loadedMembership.map(row => row.id), [lookup.id, lookup.legacy, lookup.legacyReordered, lookup.decodedID]);
			const decodedMatch = await Review.query(connection).select('id').where(field, lookup.decodedInput).firstOrFail();
			assert.equal(decodedMatch.id, lookup.decodedID);
		}
		await assert.rejects(() => Review.query(connection).wherePk(fixture.invalidLegacy.id).firstOrFail(), SyntaxError);
	}
}

const databaseURL = process.env.DB3_TEST_JSON_FIELDS_URL;
test('JSON fields share document conversion, defaults and null semantics', { skip: !databaseURL }, async () => {
	assert.equal(fixture.version, 1);
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_json_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_JSON_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
