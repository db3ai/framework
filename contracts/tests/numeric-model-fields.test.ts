import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { App } from '@db3.ai/app/server';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';
type NumericAttributes = Record<string, boolean | number | null>;

const editions: Edition[] = ['typescript', 'go', 'rust'];
const fixture = JSON.parse(readFileSync(new URL('../fixtures/numeric-model-fields-v2.json', import.meta.url), 'utf8')) as {
	version: number;
	defaults: NumericAttributes;
	defaultRow: string;
	defaultOutput: NumericAttributes;
	legacyRow: { id: string; count: number; filter: string; confidence: number; measurementOutput: number };
	cases: Array<{ id: string; input: Record<string, unknown>; preWrite: NumericAttributes; output: NumericAttributes }>;
	rejected: Array<{ field: string; input: unknown; code: string }>;
	overflow: string;
};

/** Describes the pinned public scalar builders used by every producer. */
function reviewSettings(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_numeric_review_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			enabled: field.boolean({ column: 'is_enabled', required: true, default: false }),
			count: field.integer({ column: 'review_count', required: true, min: 0, max: 20, default: 2 }),
			cursor: field.integer({ column: 'delivery_cursor', required: true, big: true, unsigned: true, default: 0 }),
			legacyFlag: field.boolean({ column: 'legacy_flag', default: true }),
			legacyCount: field.integer({ column: 'legacy_count', default: 9 }),
			confidence: field.decimal({ precision: 4, scale: 3, min: 0, max: 1, required: true, default: 0.6635 }),
			logPosition: field.decimal({ precision: 15, scale: 0, column: 'log_position' }),
			delta: field.decimal({ default: -0.00345 }),
			measurement: field.decimal({ precision: 20, scale: 4, min: 0, required: true, default: 0 }),
		}),
	});
}

/** Generates and writes the TypeScript schema and verifies rejected writes on a retained row. */
async function writeSettings(connection: Knex): Promise<void> {
	const Settings = reviewSettings('typescript');
	await new Database(connection).install(Settings);
	for (const entry of fixture.cases) {
		const record = Settings.create({ id: entry.id, logPosition: null }).setDb(connection);
		assert.deepEqual(record.toJSON(), { id: entry.id, ...fixture.defaults });
		record.assign(entry.input);
		assert.deepEqual(record.toJSON(), { id: entry.id, ...entry.output, ...entry.preWrite });
		await record.save();
	}
	for (const invalid of fixture.rejected) {
		const record = await Settings.query(connection).wherePk(fixture.cases[0]!.id).firstOrFail();
		record.assign({ [invalid.field]: invalid.input });
		assert.equal(await record.validate(), false);
		assert.ok(record.getErrors().some(error => error.field === invalid.field && error.code === invalid.code));
		await assert.rejects(() => record.save());
	}
	const record = await Settings.query(connection).wherePk(fixture.cases[0]!.id).firstOrFail();
	record.assign({ logPosition: fixture.overflow, enabled: false });
	assert.equal(await record.validate(), true);
	await assert.rejects(() => record.save(), { code: 'ER_WARN_DATA_OUT_OF_RANGE' });
}

/** Reads all producers and normalizes application predicates through the model fields. */
async function readSettings(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const Settings = reviewSettings(edition);
		for (const entry of fixture.cases) {
			const record = await Settings.query(connection).wherePk(entry.id).firstOrFail();
			assert.deepEqual(record.toJSON(), { id: entry.id, ...entry.output });
		}
		const defaultRow = await Settings.query(connection).wherePk(fixture.defaultRow).firstOrFail();
		assert.deepEqual(defaultRow.toJSON(), { id: fixture.defaultRow, ...fixture.defaultOutput });
		const normalized = await Settings.query(connection).where('cursor', '0x100').where('enabled', 'yes').firstOrFail();
		assert.equal(normalized.id, fixture.cases[0]!.id);
		const legacy = await Settings.query(connection).where('count', fixture.legacyRow.filter).firstOrFail();
		const expectedLegacy = {
			id: fixture.legacyRow.id, ...fixture.defaultOutput, count: fixture.legacyRow.count,
			confidence: fixture.legacyRow.confidence, measurement: fixture.legacyRow.measurementOutput,
		};
		assert.deepEqual(legacy.toJSON(), expectedLegacy);
		const legacyScore = await Settings.query(connection).where('confidence', fixture.legacyRow.confidence).firstOrFail();
		assert.deepEqual(legacyScore.toJSON(), expectedLegacy);
		const adjacent = await Settings.query(connection).where('measurement', fixture.cases[0]!.input.measurement).all();
		assert.deepEqual(adjacent.map(record => record.id), [fixture.cases[0]!.id]);
	}
}

const url = process.env.DB3_TEST_NUMERIC_FIELDS_URL;
test('numeric model fields own input, validation, schema and public output', { skip: !url }, async () => {
	assert.equal(fixture.version, 2);
	const endpoint = new URL(url!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_numeric_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, url);
	const phase = process.env.DB3_TEST_NUMERIC_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		if (phase === 'write') await writeSettings(db());
		else await readSettings(db());
	} finally {
		await app.close();
	}
});
