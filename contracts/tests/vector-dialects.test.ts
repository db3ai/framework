import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import knex from 'knex';
import { ActiveRecord, Database, RecordValidationError, type FieldBuilder } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import { rememberDatabaseDialect, resolveDatabaseDialect } from '@db3.ai/app/db/dialects';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';
const fixture = JSON.parse(readFileSync(new URL('../fixtures/vector-dialects-v2.json', import.meta.url), 'utf8')) as {
	version: number;
	dialects: Array<{
		name: string;
		aliases: string[];
		maximum: number;
		indexes: boolean;
		similarity: boolean;
		wire: 'bytes' | 'text';
	}>;
	initial: number[];
	saved: number[];
	initialHex: string;
	indexName: string;
	disabledIndexName: string;
	clearInputs: (string | null)[];
	rejected: { input: number[]; code: string }[];
	requests: { input: Record<string, unknown>; valid: boolean }[];
	ids: Record<Edition, string>;
};

/** Declares a native vector model that can install and read the table written by an edition. */
function vectorModel(edition: Edition) {
	return class VectorRow extends ActiveRecord {
		static override table = 'db3_vector_wire_' + edition;
		static override primaryKey = 'id';
		static override returning = false;
		static override requestFillable = ['embedding', 'backupEmbedding', 'privateEmbedding'];

		/** Declares indexed, nullable, and hidden variants using the same vector codec. */
		static override fields(field: FieldBuilder) {
			return {
				id: field.ulid(),
				embedding: field.vector({ dimensions: 3, required: true, index: undefined, indexName: fixture.indexName }),
				backupEmbedding: field.vector({ dimensions: 3, column: 'backup_vector', selectedByDefault: true }),
				privateEmbedding: field.vector({
					dimensions: 3, column: 'private_vector', required: true, hidden: true, selectedByDefault: true,
					index: false, indexName: fixture.disabledIndexName,
				}),
			};
		}

		declare id: string;
		declare embedding: number[] | null;
		declare backupEmbedding: number[] | null;
		declare privateEmbedding: number[] | null;
	};
}

test('pinned TypeScript dialects define the shared vector storage contract', async () => {
	assert.equal(fixture.version, 2);
	assert.throws(() => resolveDatabaseDialect('unsupported-vector-database'));
	for (const expected of fixture.dialects) {
		for (const alias of [expected.name, ...expected.aliases]) {
			const dialect = resolveDatabaseDialect(alias);
			assert.equal(dialect.name, expected.name);
			assert.equal(dialect.vectorMaxDimensions, expected.maximum);
			assert.equal(dialect.supportsVectorIndexes, expected.indexes);
			assert.equal(dialect.vectorColumnType(3), 'vector(3)');
			assert.equal(dialect.vectorColumnType(), 'vector');
			const wire = dialect.vectorToDbValue(fixture.initial);
			if (expected.wire === 'bytes') {
				assert.ok(Buffer.isBuffer(wire));
				assert.equal(wire.toString('hex'), fixture.initialHex);
			} else {
				assert.equal(wire, JSON.stringify(fixture.initial));
			}
			assert.deepEqual(dialect.vectorFromDbValue(wire), fixture.initial);
			assert.throws(() => dialect.vectorToDbValue([NaN]));
		}
		const dialect = resolveDatabaseDialect(expected.name);
		const compiler = knex({ client: dialect.knexClient });
		try {
			rememberDatabaseDialect(compiler, dialect);
			const query = vectorModel('typescript').query(compiler);
			assert.equal(query.supportsVectorSimilaritySearch(), expected.similarity);
		} finally {
			await compiler.destroy();
		}
	}
});

/** Checks raw array rules separately from trusted model input conversion. */
function checkRequestRules(Row: ReturnType<typeof vectorModel>): void {
	const rules = Row.validationRules();
	assert.deepEqual(rules, { embedding: ['required', 'array'], backupEmbedding: ['nullable', 'array'] });
	assert.deepEqual(Row.validationRules({ includeHidden: true }).privateEmbedding, ['required', 'array']);
	for (const example of fixture.requests) {
		assert.equal(validate(example.input, rules).valid, example.valid);
	}
}

/** Persists all field options and confirms rejected inputs leave the stored array intact. */
async function writeVectors(connection: Knex): Promise<void> {
	const Row = vectorModel('typescript');
	checkRequestRules(Row);
	await new Database(connection).install(Row);
	const record = new Row({
		id: fixture.ids.typescript, embedding: fixture.initial,
		backupEmbedding: fixture.initial, privateEmbedding: fixture.initial,
	}).setDb(connection);
	await record.save();
	const lookup = () => Row.query(connection).wherePk(record.id);
	const initial = await lookup().withField('embedding').firstOrFail();
	assert.deepEqual(initial.embedding, fixture.initial);
	assert.deepEqual(initial.backupEmbedding, fixture.initial);
	assert.deepEqual(initial.privateEmbedding, fixture.initial);
	assert.ok(!Object.hasOwn(initial.toJSON(), 'privateEmbedding'));
	assert.ok(!Object.hasOwn(initial.toAppData(), 'privateEmbedding'));
	for (const { input, code } of fixture.rejected) {
		await assert.rejects(() => lookup().patch({ backupEmbedding: input }), error =>
			error instanceof RecordValidationError && error.errors.some(field => field.field === 'backupEmbedding' && field.code === code));
		assert.deepEqual((await lookup().firstOrFail()).backupEmbedding, fixture.initial);
	}
	for (const input of fixture.clearInputs) {
		await lookup().patch({ backupEmbedding: fixture.initial });
		assert.equal(await lookup().patch({ backupEmbedding: input }), 1);
		assert.equal((await lookup().firstOrFail()).backupEmbedding, null);
	}
	await record.assign({ embedding: fixture.saved }).save();
}

/** Hydrates every producer's saved vectors with the same selection and visibility policy. */
async function readVectors(connection: Knex): Promise<void> {
	const dialect = fixture.dialects.find(entry => entry.name === process.env.DB_CONNECTION);
	assert.ok(dialect);
	for (const edition of Object.keys(fixture.ids) as Edition[]) {
		const Row = vectorModel(edition);
		const lookup = () => Row.query(connection).wherePk(fixture.ids[edition]);
		const ordinary = await lookup().firstOrFail();
		assert.equal(ordinary.embedding, null);
		assert.equal(ordinary.backupEmbedding, null);
		assert.deepEqual(ordinary.privateEmbedding, fixture.initial, edition);
		assert.ok(!Object.hasOwn(ordinary.toJSON(), 'privateEmbedding'), edition);
		const selected = await lookup().withField('embedding').firstOrFail();
		assert.deepEqual(selected.embedding, fixture.saved, edition);
		const query = Row.query(connection);
		if (dialect.similarity) {
			const nearest = await query.whereVectorSimilarTo('embedding', fixture.saved, { maxDistance: 0.001 }).first();
			assert.equal(nearest?.id, fixture.ids[edition]);
		} else {
			assert.throws(() => query.whereVectorSimilarTo('embedding', fixture.saved), /similarity.*mysql/i);
		}
	}
}

const liveURL = process.env.DB3_TEST_VECTOR_URL;
test('native vector records can be written and read across editions', { skip: !liveURL }, async () => {
	const endpoint = new URL(liveURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_vector_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, liveURL);
	const phase = process.env.DB3_TEST_VECTOR_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	try {
		if (phase === 'write') await writeVectors(db());
		else await readVectors(db());
	} finally {
		await destroyDatabase();
	}
});
