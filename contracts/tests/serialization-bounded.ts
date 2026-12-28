import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import knex from 'knex';
import { ActiveRecord, type FieldBuilder } from '@db3.ai/app/db';
import { SerializationError, Serializer, type Serializable } from '@db3.ai/app/serialization';

const endpoint = new URL(process.env.DB3_SERIALIZER_DATABASE_URL!);
assert.ok(endpoint.hostname === '127.0.0.1' && endpoint.pathname.startsWith('/db3_restore_'));
const connection = knex({ client: 'mysql2', connection: endpoint.href, pool: { min: 0, max: 24 } });
const input = JSON.parse(readFileSync(process.env.DB3_SERIALIZER_CASES!, 'utf8'));
const { fixture, valid, invalid, missing, unavailable } = input;
let constructions = 0;

/** Declares the record fields used by both registered fixture models. */
function fields(field: FieldBuilder) {
	return { id: field.bigIncrements(), title: field.string({ length: 120, required: true }) };
}

const Row = ActiveRecord.define({ table: 'serializer_lookup_rows', primaryKey: 'id', fields });
const Unavailable = ActiveRecord.define({ table: 'serializer_lookup_unavailable', primaryKey: 'id', fields });
Row.useDb(connection);
Unavailable.useDb(connection);

/** Retains constructor state so the test can observe order and model identity. */
class Request implements Serializable {
	/** Records exactly when the serializer calls the registered constructor. */
	constructor(readonly state: { rows: InstanceType<typeof Row>[]; repeated: InstanceType<typeof Row>[]; alias: InstanceType<typeof Row>; boundary: unknown }) {
		constructions++;
	}
	/** Exposes the canonical runtime state adopted by the constructor. */
	toJSON(): unknown { return this.state; }
}

const serializer = new Serializer({ classes: { [fixture.class]: Request }, models: { [fixture.model]: Row, [fixture.unavailableModel]: Unavailable } });

/** Checks the public error code and path without inspecting provider messages. */
async function checkFailure(wire: unknown, code: string, path: string): Promise<void> {
	await assert.rejects(() => serializer.deserialize(wire), error => {
		assert.ok(error instanceof SerializationError);
		assert.equal(error.code, code);
		assert.equal(error.path, path);
		return true;
	});
}

try {
	await checkFailure(invalid, 'unregistered_model', `$.state[${fixture.concurrency + 1}].model`);
	assert.equal(constructions, 0);
	console.log('DB3 restored record queries ready');
	const { state } = await serializer.deserialize<Request>(valid);
	assert.equal(constructions, 1);
	assert.deepEqual(state.rows.map(record => Number(record.get('id'))), valid.state.rows.map((reference: { id: number }) => reference.id));
	for (const record of [...state.rows, state.alias]) assert.ok(String(record.get('title')).startsWith(fixture.currentTitle + '#'));
	for (const [index, position] of fixture.repeated.entries()) assert.equal(state.repeated[index], state.rows[position - 1]);
	let boundary = state.boundary;
	for (let level = 1; level < fixture.lastReferenceDepth; level++) {
		assert.ok(Array.isArray(boundary) && boundary.length === 1);
		boundary = boundary[0];
	}
	assert.equal(boundary, state.rows.at(-1));
	assert.equal(Number(state.alias.get('id')), Number(fixture.stringKey));
	assert.notEqual(state.alias, state.rows[Number(fixture.stringKey) - 1]);
	await checkFailure(missing, 'active_record_not_found', '$.state[0]');
	await checkFailure(unavailable, 'active_record_restore_failed', '$.state[0]');
	assert.equal(constructions, 1);
} finally {
	await connection.destroy();
}
