import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ActiveRecord, Database, writeFieldSettings } from '@db3.ai/app/db';
import { db, destroyDatabase } from '@db3.ai/app/db/connection';
import { validate } from '@db3.ai/app/validation';
import type { Knex } from 'knex';

const editions = ['typescript', 'go', 'rust'] as const;
const fixture = JSON.parse(readFileSync(new URL('../fixtures/link-fields-v1.json', import.meta.url), 'utf8')) as {
	primary: { id: string; name: string };
	backup: { id: string; name: string };
	movedId: string;
	note: { id: string; title: string };
	other: { id: string; title: string };
};

/** Declares two relationships with independent SQL policies against a mapped primary key. */
function models(edition: typeof editions[number]) {
	const Reviewer = ActiveRecord.define({
		table: 'db3_link_reviewers_' + edition,
		primaryKey: 'reviewerKey',
		fields: field => ({
			reviewerKey: field.ulid({ column: 'member_key' }),
			name: field.string({ length: 64, required: true }),
			privateMemo: field.string({ column: 'private_memo', length: 64, hidden: true }),
		}),
	});
	const Note = ActiveRecord.define({
		table: 'db3_link_notes_' + edition,
		requestFillable: ['reviewer', 'backupReviewer'],
		fields: field => ({
			id: field.ulid(),
			title: field.string({ length: 64, required: true }),
			reviewer: field.link(() => Reviewer, {
				column: 'reviewer_ref', label: 'Reviewer', required: true, onDelete: 'RESTRICT', onUpdate: 'CASCADE',
			}),
			backupReviewer: field.link(() => Reviewer, {
				column: 'backup_ref', label: 'Backup reviewer', onDelete: 'SET NULL', onUpdate: 'CASCADE',
			}),
		}),
	});
	return { Reviewer, Note };
}

/** Writes relationship data through normal assignment, loading and query entry points. */
async function writeNotes(connection: Knex): Promise<void> {
	const { Reviewer, Note } = models('typescript');
	const database = new Database(connection);
	await database.install(Reviewer, Note);
	await writeFieldSettings(connection, [Reviewer, Note]);
	await Reviewer.create({ reviewerKey: fixture.primary.id, name: fixture.primary.name, privateMemo: 'private review memo' })
		.setDb(connection).save();
	const backup = await Reviewer.create({ reviewerKey: fixture.backup.id, name: fixture.backup.name })
		.setDb(connection).save();
	const shape = { reviewerKey: ' ' + fixture.primary.id.toLowerCase() + ' ' };
	const rules = Note.validationRules();
	assert.deepEqual(rules, { reviewer: ['required'], backupReviewer: ['nullable'] });
	assert.ok(validate({ reviewer: shape, backupReviewer: null }, rules).valid);
	assert.ok(!validate({ reviewer: null }, rules).valid);

	const note = Note.create({ ...fixture.note, reviewer: shape, backupReviewer: backup }).setDb(connection);
	assert.equal(note.reviewer?.id, fixture.primary.id);
	assert.equal(note.reviewer?.isLoaded(), false);
	const reviewer = await note.reviewer?.load(connection);
	assert.equal(reviewer?.name, fixture.primary.name);
	assert.equal(note.reviewer?.getLoaded(), reviewer);
	assert.equal(note.toJSON().reviewer, fixture.primary.id);
	assert.throws(() => note.assign({ reviewer: { member_key: fixture.primary.id } }), /requires the target key/);
	assert.equal(note.reviewer?.id, fixture.primary.id);
	await note.save();
	assert.equal(await Note.query(connection).where('reviewer', shape).count(), 1);
	assert.equal(await Note.query(connection).wherePk(note.id).patch({ backupReviewer: { reviewerKey: null } }), 1);
	assert.equal((await Note.query(connection).wherePk(note.id).firstOrFail()).backupReviewer, null);
	note.assign({ backupReviewer: fixture.backup.id });
	await note.save();
	await Note.create({ ...fixture.other, reviewer: fixture.primary.id }).setDb(connection).save();
}

/** Reads values produced by every edition after SQL has applied the foreign-key actions. */
async function readNotes(connection: Knex): Promise<void> {
	for (const edition of editions) {
		const { Note } = models(edition);
		const shape = { reviewerKey: ' ' + fixture.movedId.toLowerCase() + ' ' };
		const ordinary = await Note.query(connection).wherePk(fixture.note.id).firstOrFail();
		assert.equal(ordinary.reviewer?.id, fixture.movedId, edition);
		assert.equal(ordinary.backupReviewer, null, edition);
		assert.equal(ordinary.reviewer?.isLoaded(), false, edition);
		const rows = await Note.query(connection).where('reviewer', shape)
			.with('reviewer').with('backupReviewer').orderBy('id').all();
		assert.deepEqual(rows.map(row => row.id), [fixture.note.id, fixture.other.id], edition);
		assert.equal(rows[0].reviewer?.getLoaded(), rows[1].reviewer?.getLoaded(), edition);
		for (const note of rows) {
			assert.deepEqual(note.toJSON().reviewer, { reviewerKey: fixture.movedId, name: fixture.primary.name }, edition);
			assert.equal(note.toJSON().backupReviewer, null, edition);
		}
	}
}

const databaseURL = process.env.DB3_TEST_LINK_FIELDS_URL;
test('link fields use logical input and mapped foreign keys', { skip: !databaseURL }, async () => {
	const endpoint = new URL(databaseURL!);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
	assert.match(endpoint.pathname, /^\/db3_link_[0-9a-f]+$/);
	assert.equal(process.env.DATABASE_URL, databaseURL);
	try {
		const phase = process.env.DB3_TEST_LINK_FIELDS_PHASE;
		if (phase === 'write') await writeNotes(db());
		else if (phase === 'read') await readNotes(db());
		else assert.fail('Expected an explicit test phase');
	} finally {
		await destroyDatabase();
	}
});
