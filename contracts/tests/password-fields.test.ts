import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, PasswordField, RecordValidationError, writeFieldSettings } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

const editions = ['typescript', 'go', 'rust'] as const;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/password-fields-v1.json', import.meta.url), 'utf8')) as {
	minLength: number;
	hashWidth: number;
	original: string;
	trimmed: string;
	short: string;
	replacement: string;
	cancelled: string;
	backup: string;
};

/** Declares a required credential and an optional backup with field-owned storage. */
function reviewModel(edition: typeof editions[number]) {
	return ActiveRecord.define({
		table: 'db3_password_reviews_' + edition,
		requestFillable: ['password', 'backup'],
		fields: field => ({
			id: field.ulid(),
			marker: field.string({ length: 64, required: true, unique: true }),
			password: field.password({ column: 'review_hash', required: true, minLength: fixture.minLength, length: fixture.hashWidth }),
			backup: field.password({ column: 'backup_hash' }),
		}),
	});
}

/** Verifies through the bound credential without exposing its internal hash. */
async function verifies(record: ActiveRecord, plaintext: string, name = 'password'): Promise<boolean> {
	const field = record.getBoundField(name);
	assert.ok(field instanceof PasswordField);
	return field.verifyPassword(plaintext);
}

/** Requires both password fields to stay private on normal reads. */
function assertPrivate(record: ActiveRecord): void {
	for (const name of ['password', 'backup']) {
		assert.equal(record.get(name), null);
		assert.ok(!Object.hasOwn(record.toAppData(), name));
		assert.ok(!Object.hasOwn(record.toJSON(), name));
	}
}

/** Checks model validation and preserves the committed credential through retries. */
async function writeRecords(connection: Knex): Promise<void> {
	const Review = reviewModel('typescript');
	await new Database(connection).install(Review);
	await writeFieldSettings(connection, [Review]);
	assert.deepEqual(Review.validationRules(), {});
	const rules = Review.validationRules({ includeHidden: true });
	assert.deepEqual(rules.password, ['required', 'string', { rule: 'minLength', value: fixture.minLength }]);
	assert.deepEqual(rules.backup, ['nullable', 'string', { rule: 'minLength', value: 12 }]);
	assert.ok(validate({ password: fixture.original }, rules).valid);
	assert.ok(validate({ password: fixture.trimmed }, rules).errors.some(error => error.rule === 'minLength'));
	const missing = Review.create({ marker: 'invalid' }).setDb(connection);
	await rejectField(() => missing.save(), 'required');
	missing.assign({ password: fixture.short });
	await rejectField(() => missing.save(), 'minLength');

	const main = Review.create({ marker: 'review', password: fixture.original }).setDb(connection);
	const occupied = Review.create({ marker: 'used', password: fixture.original, backup: fixture.backup }).setDb(connection);
	assertPrivate(main);
	assert.equal(await verifies(main, fixture.original), false);
	await main.save();
	await occupied.save();
	assert.equal(await verifies(main, fixture.original), true);
	assert.equal(await verifies(main, fixture.trimmed), false);
	assert.equal(await verifies(occupied, fixture.backup, 'backup'), true);
	occupied.assign({ backup: '' });
	await occupied.save();
	assert.equal(await verifies(occupied, fixture.backup, 'backup'), true);

	const projection = await Review.query(connection).wherePk(main.id).select('id', 'marker').firstOrFail();
	assert.equal(await verifies(projection, fixture.original), false);
	projection.marker = 'projected';
	await projection.save();

	main.assign({ password: fixture.cancelled });
	main.marker = 'used';
	await assert.rejects(() => main.save(), { code: 'ER_DUP_ENTRY' });
	assert.equal(await verifies(main, fixture.original), true);
	assert.equal(await verifies(main, fixture.cancelled), false);
	main.assign({ password: null });
	main.marker = 'cancelled';
	await main.save();
	assert.equal(await verifies(main, fixture.original), true);
	assert.equal(await verifies(main, fixture.cancelled), false);

	const stale = await Review.query(connection).wherePk(main.id).firstOrFail();
	main.assign({ password: fixture.replacement });
	main.marker = 'used';
	await assert.rejects(() => main.save(), { code: 'ER_DUP_ENTRY' });
	assert.equal(await verifies(main, fixture.original), true);
	main.marker = 'confirmed';
	await main.save();
	assert.equal(await verifies(main, fixture.replacement), true);
	stale.assign({ password: '' });
	stale.marker = 'rotated';
	await stale.save();
}

/** Checks one credential validation failure without logging the submitted value. */
async function rejectField(run: () => Promise<unknown>, code: string): Promise<void> {
	await assert.rejects(run, error => error instanceof RecordValidationError &&
		error.errors.some(failure => failure.field === 'password' && failure.code === code && failure.value === undefined));
}

/** Verifies every producer's stored credentials via the installed public API. */
async function readRecords(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const Review = reviewModel(edition);
		assert.throws(() => Review.query(connection).where('password', fixture.original), /cannot be queried directly/);
		const rotated = await Review.query(connection).where('marker', 'rotated').firstOrFail();
		assertPrivate(rotated);
		assert.equal(await verifies(rotated, fixture.replacement), true, edition);
		assert.equal(await verifies(rotated, fixture.original), false, edition);
		assert.equal(await verifies(rotated, fixture.backup, 'backup'), false, edition);
		const occupied = await Review.query(connection).where('marker', 'used').firstOrFail();
		assertPrivate(occupied);
		assert.equal(await verifies(occupied, fixture.original), true, edition);
		assert.equal(await verifies(occupied, fixture.backup, 'backup'), true, edition);
	}
}

const databaseURL = process.env.DB3_TEST_PASSWORD_FIELDS_URL;
test('TypeScript owns password validation and committed credential state', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_password_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	try {
		const phase = process.env.DB3_TEST_PASSWORD_FIELDS_PHASE;
		if (phase === 'write') await writeRecords(db());
		else if (phase === 'read') await readRecords(db());
		else assert.fail('Expected an explicit test phase');
	} finally {
		await destroyDatabase();
	}
});
