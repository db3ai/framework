import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { App } from '@db3.ai/app/server';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/generated-numeric-ids-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	first: { id: number; label: string; updated: string };
	imported: { id: number; label: string };
	entryId: string;
	zeroLabel: string;
	legacyLabel: string;
	retryLabel: string;
	rollbackLabel: string;
	parallelLabels: string[];
	typeScriptUnsafeId: string;
};

/** Defines a review ledger whose database allocates the parent key and whose entries reuse it. */
function reviewModels(edition: Edition) {
	const Review = ActiveRecord.define({
		table: 'db3_gen_reviews_' + edition,
		primaryKey: 'number',
		fields: field => ({
			number: field.bigIncrements({ column: 'review_number' }),
			label: field.string({ length: 80, required: true, unique: true }),
		}),
	});
	const Entry = ActiveRecord.define({
		table: 'db3_gen_entries_' + edition,
		fields: field => ({
			id: field.ulid({ primary: true }),
			review: field.link(() => Review, { column: 'review_number', required: true }),
		}),
	});
	const Empty = ActiveRecord.define({
		table: 'db3_gen_empty_' + edition,
		fields: field => ({ id: field.bigIncrements() }),
	});
	return { Review, Entry, Empty };
}

/** Exercises insert acknowledgement, retries, concurrent saves and caller-owned rollback. */
async function writeReviews(connection: Knex): Promise<void> {
	const { Review, Entry, Empty } = reviewModels('typescript');
	await new Database(connection).install(Review, Entry, Empty);
	const first = Review.create({ label: fixture.first.label }).setDb(connection);
	assert.equal(first.number, null);
	await first.save();
	assert.equal(first.number, fixture.first.id);
	first.label = fixture.first.updated;
	await first.save();
	await Entry.create({ id: fixture.entryId, review: first.number }).setDb(connection).save();
	const imported = await Review.create({ number: fixture.imported.id, label: fixture.imported.label }).setDb(connection).save();
	assert.equal(imported.number, fixture.imported.id);
	const zero = await Review.create({ number: 0, label: fixture.zeroLabel }).setDb(connection).save();
	assert.ok(zero.number! > fixture.imported.id);
	const empty = await Empty.create().setDb(connection).save();
	assert.equal(empty.id, fixture.first.id);

	const retry = Review.create({ label: fixture.first.updated }).setDb(connection);
	await assert.rejects(() => retry.save(), { code: 'ER_DUP_ENTRY' });
	assert.equal(retry.number, null);
	retry.label = fixture.retryLabel;
	await retry.save();
	assert.ok(retry.number! > zero.number!);

	const parallel = await Promise.all(fixture.parallelLabels.map(label => Review.create({ label }).setDb(connection).save()));
	assert.equal(new Set(parallel.map(record => record.number)).size, parallel.length);
	for (const saved of parallel) {
		const loaded = await Review.query(connection).wherePk(saved.number).firstOrFail();
		assert.equal(loaded.label, saved.label);
	}
	const rollback = new Error('roll back this fixture review');
	await assert.rejects(connection.transaction(async transaction => {
		const pending = await Review.create({ label: fixture.rollbackLabel }).setDb(transaction).save();
		assert.ok(pending.number);
		assert.equal((await Review.query(transaction).wherePk(pending.number).firstOrFail()).label, fixture.rollbackLabel);
		throw rollback;
	}), rollback);
	assert.equal(await Review.query(connection).where('label', fixture.rollbackLabel).count(), 0);
}

/** Reads every producer's stored keys and expands the referenced review through the public API. */
async function readReviews(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as Edition[]) {
		const { Review, Entry, Empty } = reviewModels(edition);
		const first = await Review.query(connection).wherePk(fixture.first.id).firstOrFail();
		assert.equal(first.label, fixture.first.updated);
		const entry = await Entry.query(connection).wherePk(fixture.entryId).with('review').firstOrFail();
		assert.deepEqual(entry.toJSON().review, { number: fixture.first.id, label: fixture.first.updated });
		assert.equal((await Review.query(connection).wherePk(fixture.imported.id).firstOrFail()).label, fixture.imported.label);
		assert.equal((await Review.query(connection).wherePk(0).firstOrFail()).label, fixture.legacyLabel);
		assert.equal((await Empty.query(connection).firstOrFail()).id, fixture.first.id);
		const parallel = await Review.query(connection).whereIn('label', fixture.parallelLabels).all();
		assert.equal(new Set(parallel.map(record => record.number)).size, fixture.parallelLabels.length);
		assert.equal(await Review.query(connection).where('label', fixture.rollbackLabel).count(), 0);
	}
}

/** Ensures an acknowledged insert outside the JavaScript key range cannot be replayed by saving again. */
async function rejectUnusableIdentity(connection: Knex): Promise<void> {
	const Large = ActiveRecord.define({
		table: 'db3_gen_unsafe_typescript',
		fields: field => ({ id: field.bigIncrements() }),
	});
	assert.match(fixture.typeScriptUnsafeId, /^\d+$/);
	await new Database(connection).install(Large);
	await connection.raw('ALTER TABLE ?? AUTO_INCREMENT = ' + fixture.typeScriptUnsafeId, [Large.table]);
	const record = Large.create().setDb(connection);
	await assert.rejects(() => record.save(), /did not return a safe numeric primary key/);
	await assert.rejects(() => record.save(), /did not return a safe numeric primary key/);
	assert.equal(record.id, null);
	assert.equal(await Large.query(connection).count(), 1);
}

const url = process.env.DB3_TEST_NUMERIC_FIELDS_URL;
test('database-generated numeric keys become usable record identities', { skip: !url }, async () => {
	assert.equal(fixture.version, 1);
	const endpoint = new URL(url!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_numeric_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, url);
	const phase = process.env.DB3_TEST_NUMERIC_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		if (phase === 'write') {
			await writeReviews(db());
			await rejectUnusableIdentity(db());
		} else await readReviews(db());
	} finally {
		await app.close();
	}
});
