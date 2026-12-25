import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, RecordValidationError } from '@db3.ai/app/db';
import { db } from '@db3.ai/app/db/connection';
import { App } from '@db3.ai/app/server';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

type Edition = 'typescript' | 'go' | 'rust';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/uuid-fields-v1.json', import.meta.url), 'utf8')) as {
	version: number;
	generatedPattern: string;
	workspace: { name: string; renamed: string; importedName: string; importedId: string };
	run: { name: string; externalId: string; externalInput: string };
	defaults: { literal: string; factory: string };
	legacy: { name: string; id: string; externalId: string; strictId: string };
	rejected: Array<{ field: string; input: unknown; code: string }>;
};
const generated = new RegExp(fixture.generatedPattern);

/** Declares a Notes review workspace and linked runs with the same UUID storage in each edition. */
function workspaceModels(edition: Edition) {
	const Workspace = ActiveRecord.define({
		table: `db3_uuid_workspaces_${edition}`,
		fields: field => ({
			id: field.charUuid({ column: 'workspace_key', primary: true, default: () => randomUUID() }),
			name: field.string({ length: 64, required: true, unique: true }),
		}),
	});
	const Run = ActiveRecord.define({
		table: `db3_uuid_runs_${edition}`,
		fields: field => ({
			id: field.charUuid({ primary: true, default: () => randomUUID() }),
			name: field.string({ length: 64, required: true, unique: true }),
			workspaceKey: field.charUuid({ column: 'source_workspace_key', required: true, index: true }),
			workspace: field.link(() => Workspace, { column: 'workspace_ref', required: true }),
			externalId: field.charUuid({ column: 'external_id', length: 40 }),
			strictId: field.charUuid({ column: 'strict_id', length: 40, maxLength: 40, trim: false }),
			correlation: field.charUuid({ column: 'correlation_id', default: fixture.defaults.literal }),
			session: field.charUuid({ column: 'session_id', default: () => fixture.defaults.factory }),
		}),
	});
	return { Workspace, Run };
}

/** Builds the review schema and exercises creation, an update and rejection of invalid UUIDs. */
async function writeWorkspaces(connection: Knex): Promise<void> {
	const { Workspace, Run } = workspaceModels('typescript');
	await new Database(connection).install(Workspace, Run);
	const first = Workspace.create({ name: fixture.workspace.name }).setDb(connection);
	const generatedId = first.id ?? '';
	assert.match(generatedId, generated);
	assert.notEqual(Workspace.create().id, generatedId);
	await first.save();
	first.name = fixture.workspace.renamed;
	await first.save();
	assert.equal(first.id, generatedId);
	const imported = Workspace.create({ id: ' ' + fixture.workspace.importedId + ' ', name: fixture.workspace.importedName }).setDb(connection);
	await imported.save();
	assert.equal(imported.id, fixture.workspace.importedId);

	const run = Run.create({
		name: fixture.run.name, workspace: first.id, workspaceKey: imported.id,
		externalId: fixture.run.externalInput, strictId: '',
	}).setDb(connection);
	assert.match(run.id ?? '', generated);
	assert.equal(run.externalId, fixture.run.externalId);
	assert.equal(run.strictId, null);
	await run.save();
	const rules = { externalId: Run.validationRules().externalId };
	assert.ok(validate({ externalId: fixture.run.externalId }, rules).valid);
	assert.ok(validate({ externalId: fixture.legacy.externalId }, rules).errors.some(error => error.rule === 'uuid'));
	assert.ok(validate({ externalId: fixture.run.externalInput }, rules).errors.some(error => error.rule === 'uuid'));
	for (const { field, input, code } of fixture.rejected) {
		const current = await Run.query(connection).wherePk(run.id).firstOrFail();
		current.assign({ [field]: input });
		await assert.rejects(() => current.save(), error => error instanceof RecordValidationError &&
			error.errors.some(failure => failure.field === field && failure.code === code));
	}
}

/** Looks up each producer's generated and imported records through mapped fields and relations. */
async function readWorkspaces(connection: Knex): Promise<void> {
	for (const edition of ['typescript', 'go', 'rust'] as const) {
		const { Workspace, Run } = workspaceModels(edition);
		const imported = await Workspace.query(connection).wherePk(fixture.workspace.importedId.toLowerCase()).firstOrFail();
		assert.equal(imported.id, fixture.workspace.importedId);
		const run = await Run.query(connection).where('externalId', fixture.run.externalInput).with('workspace').firstOrFail();
		assert.match(run.id ?? '', generated);
		assert.equal(run.workspaceKey, imported.id);
		assert.equal(run.externalId, fixture.run.externalId);
		assert.equal(run.strictId, null);
		assert.deepEqual([run.correlation, run.session], [fixture.defaults.literal, fixture.defaults.factory]);
		const owner = await Workspace.query(connection).where('name', fixture.workspace.renamed).firstOrFail();
		assert.match(owner.id ?? '', generated);
		assert.deepEqual(run.toJSON().workspace, owner.toJSON());
		const legacy = await Run.query(connection).wherePk(fixture.legacy.id).where('externalId', fixture.legacy.externalId).with('workspace').firstOrFail();
		assert.equal(legacy.id, fixture.legacy.id);
		assert.equal(legacy.externalId, fixture.legacy.externalId);
		assert.equal(legacy.strictId, fixture.legacy.strictId);
		assert.deepEqual(legacy.toJSON().workspace, imported.toJSON());
		assert.equal(legacy.correlation, '');
		assert.equal(legacy.toJSON().correlation, fixture.defaults.literal);
		assert.equal(legacy.session, fixture.defaults.factory);
	}
}

const databaseURL = process.env.DB3_TEST_UUID_FIELDS_URL;
test('text UUID fields share generated identities, foreign keys and legacy reads', { skip: !databaseURL }, async () => {
	assert.equal(fixture.version, 1);
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_uuid_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	const phase = process.env.DB3_TEST_UUID_FIELDS_PHASE;
	assert.ok(phase === 'write' || phase === 'read');
	const app = new App({ config: { security: { key: Buffer.alloc(32, 1) } } });
	try {
		await (phase === 'write' ? writeWorkspaces(db()) : readWorkspaces(db()));
	} finally {
		await app.close();
	}
});
