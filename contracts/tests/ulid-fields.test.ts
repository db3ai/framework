import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, RecordValidationError } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

const editions = ['typescript', 'go', 'rust'] as const;
type Edition = typeof editions[number];
const fixture = JSON.parse(readFileSync(new URL('../fixtures/ulid-fields-v1.json', import.meta.url), 'utf8')) as {
	generatedPattern: string;
	application: { input: string; key: string; external: string };
	legacy: { key: string; reference: string; external: string };
	database: { key: string; token: string; explicit: string };
	rejected: Array<{ field: string; value: string; code: string }>;
};
const generated = new RegExp(fixture.generatedPattern);

/** Declares Notes IDs and the receipt keys supplied by the database. */
function models(edition: Edition) {
	const Note = ActiveRecord.define({
		table: 'db3_ulid_notes_' + edition,
		fields: field => ({
			id: field.ulid(),
			marker: field.string({ length: 64, required: true }),
			reference: field.ulid({ column: 'review_ref', generated: false, primary: false, required: false }),
			external: field.ulid({ column: 'external_ref', generated: false, primary: false, required: false, uppercase: false, trim: false }),
		}),
	});
	const Receipt = ActiveRecord.define({
		table: 'db3_ulid_receipts_' + edition,
		fields: field => ({
			id: field.ulid({ generated: 'db' }),
			marker: field.string({ length: 64, required: true }),
			token: field.ulid({ column: 'review_token', generated: 'db', primary: false }),
		}),
	});
	return { Note, Receipt };
}

/** Checks creation, request validation, database acknowledgement and retry safety. */
async function writeRecords(connection: Knex): Promise<void> {
	const { Note, Receipt } = models('typescript');
	const created = Note.create({
		marker: 'application', reference: fixture.application.input, external: fixture.application.external,
	}).setDb(connection);
	const key = created.id;
	assert.match(key ?? '', generated);
	assert.notEqual(key, Note.create().id);
	assert.equal(created.reference, fixture.application.key);
	assert.equal(created.external, fixture.application.external);
	await created.save();
	assert.equal(created.id, key);
	const rules = { reference: Note.validationRules().reference };
	assert.ok(validate({ reference: fixture.legacy.reference }, rules).valid);
	assert.ok(validate({ reference: fixture.application.input }, rules).errors.some(item => item.rule === 'ulid'));
	for (const { field, value, code } of fixture.rejected) {
		const record = Note.create({ marker: 'invalid' }).setDb(connection);
		record.set(field, value);
		await assert.rejects(() => record.save(), error => error instanceof RecordValidationError &&
			error.errors.some(item => item.field === field && item.code === code));
	}

	const receipt = Receipt.create({ marker: 'pending' }).setDb(connection);
	assert.equal(receipt.id, null);
	await receipt.save();
	assert.equal(receipt.id, fixture.database.key);
	assert.equal(receipt.token, fixture.database.token);
	receipt.marker = 'delivered';
	await receipt.save();
	assert.equal(receipt.id, fixture.database.key);

	const conflict = Receipt.create({ marker: 'retry' }).setDb(connection);
	await assert.rejects(() => conflict.save(), { code: 'ER_DUP_ENTRY' });
	assert.equal(conflict.id, null);
	assert.equal(conflict.marker, 'retry');
	conflict.id = fixture.database.explicit;
	await conflict.save();
	assert.equal(conflict.id, fixture.database.explicit);
	assert.equal(conflict.token, fixture.database.token);
}

/** Reads each writer's physical values and updates an imported row using its stored key. */
async function readRecords(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const { Note, Receipt } = models(edition);
		const created = await Note.query(connection).where('reference', fixture.application.input).firstOrFail();
		assert.equal(created.marker, 'application');
		assert.equal(created.external, fixture.application.external);
		const legacy = await Note.query(connection).where('external', fixture.legacy.external).firstOrFail();
		assert.equal(legacy.id, fixture.legacy.key);
		assert.equal(legacy.reference, fixture.legacy.reference);
		if (edition === 'typescript') {
			legacy.marker = 'reviewed';
			await legacy.save();
			const reviewed = await Note.query(connection).where('external', fixture.legacy.external).firstOrFail();
			assert.equal(reviewed.marker, 'reviewed');
		}
		const delivered = await Receipt.query(connection).where('marker', 'delivered').firstOrFail();
		assert.equal(delivered.id, fixture.database.key);
		assert.equal(delivered.token, fixture.database.token);
	}
}

test('TypeScript uses shared ULID model fields on MariaDB', async () => {
	try {
		const phase = process.env.DB3_TEST_ULID_FIELDS_PHASE;
		if (phase === 'write') await writeRecords(db());
		else if (phase === 'read') await readRecords(db());
		else assert.fail('Expected an explicit test phase');
	} finally {
		await destroyDatabase();
	}
});
