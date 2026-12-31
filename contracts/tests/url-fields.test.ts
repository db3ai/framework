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
type URLField = 'target' | 'source' | 'localPreview' | 'archive' | 'shortLink' | 'verbatim' | 'seeded' | 'suggested' | 'favicon';
type Values = Partial<Record<URLField, string | null>>;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/url-fields-v1.json', import.meta.url), 'utf8')) as {
	narrowLength: number;
	defaults: { seeded: string; suggested: string; favicon: string };
	savedDefaults: Values;
	cases: Array<{ id: string; input: Partial<Record<URLField, unknown>>; output: Values }>;
	legacy: Array<{ id: string; output: Values }>;
	rejected: Array<{ field: URLField; input: unknown; code: 'required' | 'maxLength' | 'coercion' }>;
	requests: Array<{ field: URLField; input: unknown; rules: string[] }>;
	lookups: Array<{ field: URLField; input: unknown; ids: string[] }>;
};

/** Defines the same Notes source review over every edition's table. */
function reviewModel(edition: Edition) {
	return ActiveRecord.define({
		table: 'db3_url_review_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			target: field.url({ column: 'target_url', label: 'Review target', required: true }),
			source: field.url({ column: 'source_url' }),
			localPreview: field.url({ column: 'local_preview_url', defaultProtocol: 'http://', requirePublicHostname: false }),
			archive: field.url({ column: 'archive_url', allowedProtocols: ['ftp:'] }),
			shortLink: field.url({ column: 'short_url', maxLength: fixture.narrowLength }),
			verbatim: field.url({ column: 'verbatim_url', trim: false }),
			seeded: field.url({ column: 'seeded_url', default: fixture.defaults.seeded }),
			suggested: field.url({ column: 'suggested_url', default: () => fixture.defaults.suggested }),
			favicon: field.url({ column: 'favicon_url', default: fixture.defaults.favicon }),
		}),
	});
}

/** Persists URL examples through the pinned runtime and tests raw request and model errors. */
async function writeReviews(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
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
		await Review.create({ ...entry.input, id: entry.id }).setDb(connection).save();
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

/** Reads every writer's rows and checks canonical equality, membership and SQL NULL lookups. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const Review = reviewModel(edition);
		for (const entry of [...fixture.cases, ...fixture.legacy]) {
			const row = await Review.query(connection).wherePk(entry.id).firstOrFail();
			assert.deepEqual(row.toJSON(), { id: entry.id, ...fixture.savedDefaults, ...entry.output }, edition + ' ' + entry.id);
		}
		for (const lookup of fixture.lookups) {
			const rows = await Review.query(connection).where(lookup.field, lookup.input).orderBy('id').all();
			assert.deepEqual(rows.map(row => row.id), lookup.ids, edition + ' ' + lookup.field);
		}
		const [first, second] = fixture.cases;
		const loaded = await Review.query(connection).wherePk(first.id).firstOrFail();
		const rows = await Review.query(connection).whereIn('target', [loaded.target, second.input.target]).orderBy('id').all();
		assert.deepEqual(rows.map(row => row.id), [first.id, second.id]);
		assert.equal((await Review.query(connection).whereNull('seeded').orderBy('id').firstOrFail()).id, second.id);
	}
}

const databaseURL = process.env.DB3_TEST_URL_FIELDS_URL;
test('URL fields share Notes link normalization, raw storage and lookups', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_url_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_URL_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeReviews(db()) : readReviews(db()));
	} finally {
		await app.close();
	}
});
