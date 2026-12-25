import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { EmailField, UlidField } from '../../packages/app/src/db/fields';
import type { FieldContext } from '../../packages/app/src/db/FieldType';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/field-values-v1.json', import.meta.url), 'utf8'));
const model: FieldContext['model'] = { table: 'fixture_accounts', primaryKey: 'id', fields: () => ({}) };

/** Exercises the real change, validation and storage methods on portable values. */
test('normalizes email and a nullable media identifier before persistence', async () => {
	assert.equal(fixture.version, 1);
	const email = new EmailField({ required: true });
	const emailState = email.createState();
	const emailContext = { model, fieldName: 'email' };
	email.setValue(emailState, fixture.email.input, emailContext);
	assert.deepEqual(await email.validate(emailState, emailContext), []);
	assert.deepEqual(await email.getDataForDb(emailState, emailContext, { isInsert: true, onlyDirty: false }), { email: fixture.email.stored });
	email.setValue(emailState, fixture.email.invalid, emailContext);
	assert.ok((await email.validate(emailState, emailContext)).some(error => error.code === 'email'));

	const avatar = new UlidField({ generated: false, required: false });
	const avatarState = avatar.createState();
	const avatarContext = { model, fieldName: 'avatar' };
	avatar.setValue(avatarState, fixture.avatar.input, avatarContext);
	assert.equal(avatar.getValue(avatarState, avatarContext), fixture.avatar.stored);
	avatar.setValue(avatarState, null, avatarContext);
	assert.equal(avatar.getValue(avatarState, avatarContext), null);
	avatar.setValue(avatarState, fixture.avatar.invalid, avatarContext);
	assert.ok((await avatar.validate(avatarState, avatarContext)).some(error => error.code === 'ulid'));
});
