import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ActiveRecord, mariaDbDialect } from '../index';
import { DatabaseMigrationManager } from '../migrations';
import { createGeneratedTestDatabase } from '../test/db';

interface NoteInput {
	id: string;
	title: string;
}

interface Fixture {
	version: number;
	table: string;
	initialTitleLength: number;
	expandedTitleLength: number;
	editorNoteLength: number;
	statusLength: number;
	statusDefault: string;
	existing: NoteInput;
	olderWriter: NoteInput;
}

/** Reads the common field and row inputs for the schema generation contract. */
async function readFixture(): Promise<Fixture> {
	const override = process.env.DB3_CONTRACTS_DIR;
	const file = override
		? join(override, 'fixtures', 'schema-generation-v1.json')
		: new URL('../../../../../contracts/fixtures/schema-generation-v1.json', import.meta.url);
	return JSON.parse(await readFile(file, 'utf8')) as Fixture;
}

/** Defines the initial, expanded, and data-dependent model versions without applying schema. */
function defineModels(fixture: Fixture) {
	class OldNote extends ActiveRecord.define({
		table: fixture.table,
		/** Describes the fields the older release supplied. */
		fields(field) {
			return {
				id: field.ulid({ generated: false }),
				title: field.string({ required: true, length: fixture.initialTitleLength }),
			};
		},
	}) {}
	class ExpandedNote extends OldNote.define({
		/** Adds a nullable field and a static default while widening the title. */
		fields(field) {
			return {
				title: field.string({ required: true, length: fixture.expandedTitleLength }),
				editorNote: field.string({
					column: 'editor_note', length: fixture.editorNoteLength,
					indexes: [{ name: 'notes_editor_index', columns: ['editor_note'] }],
				}),
				reviewStatus: field.string({
					column: 'review_status', required: true, length: fixture.statusLength,
					default: fixture.statusDefault,
				}),
			};
		},
	}) {}
	class BlockedNote extends ExpandedNote.define({
		/** Introduces a required column that needs a reviewed backfill. */
		fields(field) {
			return { requiredLabel: field.string({ column: 'required_label', required: true, length: 80 }) };
		},
	}) {}
	return { OldNote, ExpandedNote, BlockedNote };
}

/** Generates and applies local assets with the same inputs as the Go and Rust planners. */
it('generates the shared additive model changes and refuses a required column without a default', async () => {
	const fixture = await readFixture();
	expect(fixture.version).toBe(1);
	expect(fixture.table).toBe('portable_generated_notes');
	const { OldNote, ExpandedNote, BlockedNote } = defineModels(fixture);
	const directory = await mkdtemp(join(tmpdir(), 'db3-schema-contract-'));
	try {
		const { db, destroy } = await createGeneratedTestDatabase('generated_contract');
		try {
			const commit = join(directory, 'schema.snapshot.json');
			/** Uses one frozen migration path for all three development model versions. */
			function manager(model: typeof OldNote, timestamp: string) {
				return new DatabaseMigrationManager({
					db, models: [model], dialect: mariaDbDialect, environment: 'test',
					migrationsDirectory: join(directory, 'migrations'), snapshotFile: commit,
					migrationExtension: '.mjs', loadExtensions: ['.mjs'], now: () => new Date(timestamp),
				});
			}
			const initial = manager(OldNote, '2026-12-11T00:00:01Z');
			expect(await initial.makeMigration({ name: 'initial' })).toMatchObject({ generated: true, blocked: false });
			expect((await initial.migrate()).applied).toHaveLength(1);
			await new OldNote(fixture.existing, { db }).save();

			const before = await readFile(commit, 'utf8');
			const unsafe = manager(BlockedNote, '2026-12-11T00:00:02Z');
			expect(await unsafe.makeMigration({ name: 'unsafe' })).toMatchObject({ generated: false, blocked: true });
			expect(await readFile(commit, 'utf8')).toBe(before);
			expect(await db.schema.hasColumn(fixture.table, 'required_label')).toBe(false);

			const expanded = manager(ExpandedNote, '2026-12-11T00:00:03Z');
			expect(await expanded.makeMigration({ name: 'expand' })).toMatchObject({ generated: true, blocked: false });
			expect((await expanded.migrate()).applied).toHaveLength(1);
			await new OldNote(fixture.olderWriter, { db }).save();
			for (const row of [fixture.existing, fixture.olderWriter]) {
				const record = await ExpandedNote.query(db).wherePk(row.id).firstOrFail();
				expect(record.title).toBe(row.title);
				expect(record.editorNote).toBeNull();
				expect(record.reviewStatus).toBe(fixture.statusDefault);
			}
			const width = await db<{ width: number }>('information_schema.COLUMNS')
				.select({ width: 'CHARACTER_MAXIMUM_LENGTH' })
				.whereRaw('TABLE_SCHEMA = DATABASE()')
				.where({ TABLE_NAME: fixture.table, COLUMN_NAME: 'title' }).first();
			expect(Number(width?.width)).toBe(fixture.expandedTitleLength);
			expect(await expanded.check()).toMatchObject({
				matches: true,
				plan: { safeChanges: [], blockedChanges: [] },
			});
			await db.raw('ALTER TABLE ?? ALTER COLUMN ?? SET DEFAULT ?', [fixture.table, 'review_status', 'changed default']);
			expect((await expanded.check()).matches).toBe(false);
		} finally {
			await destroy();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
