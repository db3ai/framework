import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
	ActiveRecord, Database, EncryptedJsonFieldError, RecordValidationError, writeFieldSettings,
	type FieldBuilder, type FieldConfig,
} from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { App } from '@db3.ai/app/server';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';
type Credential = { token: string; scopes: string[]; active: boolean };

const fixture = JSON.parse(readFileSync(new URL('../fixtures/encrypted-json-v2.json', import.meta.url), 'utf8')) as {
	version: number;
	applicationKey: string;
	initial: Credential;
	rotated: Credential;
	malformedInput: string;
	emptyStringDocument: string;
	nullInputs: (string | null)[];
	requests: { input: Record<string, unknown>; valid: boolean }[];
	ids: Record<Edition, string>;
	wrongTableId: string;
};

/** Declares the pinned TypeScript field backed by a nonpublic physical column. */
function integrationModel(edition: Edition) {
	return class Integration extends ActiveRecord {
		static override table = 'db3_encrypted_wire_' + edition;
		static override primaryKey = 'id';
		static override requestFillable = ['secret', 'backup'];

		/** Declares private required and optional values with explicit selection. */
		static override fields(field: FieldBuilder) {
			return {
				id: field.ulid(),
				label: field.string({ required: true }),
				secret: field.encryptedJson<Credential>({ column: 'integration_config', required: true, selectedByDefault: false }),
				backup: field.encryptedJson<Credential>({ column: 'backup_config', selectedByDefault: false }),
			};
		}

		declare id: string;
		declare label: string;
		declare secret: Credential | null;
		declare backup: unknown;
	};
}

/** Checks that private JSON derives presence rules only for the explicit hidden-field policy. */
function checkRequestRules(Model: ReturnType<typeof integrationModel>): void {
	assert.deepEqual(Model.validationRules(), {});
	const rules = Model.validationRules({ includeHidden: true });
	assert.deepEqual(rules, { secret: ['required'], backup: ['nullable'] });
	for (const example of fixture.requests) {
		assert.equal(validate(example.input, rules).valid, example.valid);
	}
}

/** Rejects inherited field options for which ciphertext cannot supply the declared behavior. */
function checkUnsupportedSchema(): void {
	const invalidOptions: FieldConfig[] = [
		{ default: () => fixture.initial }, { default: null }, { generated: 'db' }, { primary: true },
		{ unique: true }, { index: true }, { indexName: 'invalid_index' },
		{ indexes: [{ name: 'invalid_index', columns: ['secret'] }] },
	];
	for (const options of invalidOptions) {
		const Invalid = ActiveRecord.define({
			table: 'db3_invalid_settings',
			fields: field => ({ id: field.ulid(), secret: field.encryptedJson(options) }),
		});
		assert.throws(() => Database.getSchema(Invalid), EncryptedJsonFieldError);
	}
	const InvalidPrimary = ActiveRecord.define({
		table: 'db3_invalid_settings',
		primaryKey: 'secret',
		fields: field => ({ secret: field.encryptedJson() }),
	});
	assert.throws(() => Database.getSchema(InvalidPrimary), EncryptedJsonFieldError);
}

/** Exercises required values, clearing optional settings and keeping validated plaintext private. */
async function writeIntegration(connection: Knex): Promise<void> {
	const Model = integrationModel('typescript');
	checkRequestRules(Model);
	checkUnsupportedSchema();
	await new Database(connection).install(Model);
	await writeFieldSettings(connection, [Model]);
	const id = fixture.ids.typescript;
	const record = new Model({ id, label: 'original', secret: fixture.initial, backup: null }).setDb(connection);
	await record.save();
	assert.equal(Object.hasOwn(record.toJSON(), 'secret'), false);
	const stored = () => connection(Model.table).where({ id }).first('integration_config', 'backup_config');
	const query = Model.query(connection).wherePk(id);
	const original = await stored();
	const ordinary = await query.first();
	assert.ok(ordinary);
	assert.equal(ordinary.secret, null);
	ordinary.label = 'renamed';
	await ordinary.save();
	const renamed = await stored();
	assert.ok(original.integration_config === renamed.integration_config, 'a public-only update changed the protected value');
	for (const input of [...fixture.nullInputs, fixture.emptyStringDocument]) {
		record.assign({ secret: input });
		await assert.rejects(() => record.save(), error => error instanceof RecordValidationError &&
			error.errors.length === 1 && error.errors[0].field === 'secret' &&
			error.errors[0].code === 'required' && error.errors[0].value === undefined);
		assert.ok((await stored()).integration_config === original.integration_config);
	}
	record.secret = fixture.initial;
	await record.save();
	const resealed = await stored();
	assert.ok(original.integration_config !== resealed.integration_config, 'a fresh assignment reused ciphertext');
	record.secret = fixture.rotated;
	assert.throws(() => record.assign({ secret: fixture.malformedInput }), error =>
		error instanceof EncryptedJsonFieldError && error.cause === undefined &&
		!error.message.includes(fixture.malformedInput));
	await record.save();
	for (const input of fixture.nullInputs) {
		assert.equal(await query.patch({ backup: fixture.emptyStringDocument }), 1);
		assert.equal((await query.withField('backup').firstOrFail()).backup, '');
		assert.equal(await query.patch({ backup: input }), 1);
		assert.equal((await query.withField('backup').firstOrFail()).backup, null);
		assert.equal((await stored()).backup_config, null);
	}
}

/** Proves compatible hydration, public omission and rejection of moved ciphertext. */
async function readIntegrations(connection: Knex): Promise<void> {
	for (const edition of Object.keys(fixture.ids) as Edition[]) {
		const Model = integrationModel(edition);
		const id = fixture.ids[edition];
		const selected = await Model.query(connection).wherePk(id).withField('secret').first();
		assert.ok(selected);
		assert.equal(selected.label, 'renamed');
		assert.deepEqual(selected.secret, fixture.rotated);
		assert.equal(Object.hasOwn(selected.toJSON(), 'secret'), false);
		assert.equal(Object.hasOwn(selected.toAppData(), 'secret'), false);
		assert.throws(() => Model.query(connection).where('secret', fixture.rotated), /cannot be queried/);
		await assert.rejects(() => Model.query(connection).wherePk(id).withField('backup').first(), /could not be decrypted/);
	}
	await assert.rejects(
		() => integrationModel('go').query(connection).wherePk(fixture.wrongTableId).withField('secret').first(),
		/could not be decrypted/,
	);
}

const liveURL = process.env.DB3_TEST_ENCRYPTED_URL;
test('encrypted integration values retain their field ownership across editions', { skip: !liveURL }, async () => {
	assert.equal(fixture.version, 2);
	const endpoint = new URL(liveURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_encrypted_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, liveURL);
	const phase = process.env.DB3_TEST_ENCRYPTED_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: fixture.applicationKey } } });
	try {
		if (phase === 'write') await writeIntegration(db());
		else await readIntegrations(db());
	} finally {
		await app.close();
	}
});
