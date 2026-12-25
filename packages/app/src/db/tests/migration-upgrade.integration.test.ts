import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Knex } from 'knex';
import { expect, it } from 'vitest';
import { defineSubApp } from '../../apps';
import { App } from '../../index';
import { ActiveRecord, mariaDbDialect } from '../index';
import { collectModelSchema, DatabaseMigrationManager, serializeSchemaSnapshot } from '../migrations';
import { createGeneratedTestDatabase } from '../test/db';

/** Model shipped by the first release of the portable migration fixture. */
class OldNote extends ActiveRecord.define({
	table: 'portable_migration_notes',
	/** Describes the columns an older process still reads and writes. */
	fields(field) {
		return {
			id: field.integer({ big: true, required: true, primary: true }),
			title: field.string({ required: true, length: 80, maxLength: 80 }),
		};
	},
}) {}

/** Model shipped when the app introduces an optional editor note. */
class ExpandedNote extends OldNote.define({
	/** Adds the nullable text column without changing the initial fields. */
	fields(field) {
		return { editorNote: field.string({ column: 'editor_note', length: 80, maxLength: 80 }) };
	},
}) {}

interface Source {
	id: string;
	up: string;
	down?: string;
}

interface NoteInput {
	id: number;
	title: string;
}

interface Fixture {
	version: number;
	table: string;
	initial: Source;
	expand: Source;
	existing: NoteInput;
	olderWriter: NoteInput;
	annotation: string;
}

/** Reads the versioned statements and observations shared with Go and Rust. */
async function readFixture(): Promise<Fixture> {
	const override = process.env.DB3_CONTRACTS_DIR;
	const file = override
		? join(override, 'fixtures', 'migration-upgrade-v1.json')
		: new URL('../../../../../contracts/fixtures/migration-upgrade-v1.json', import.meta.url);
	return JSON.parse(await readFile(file, 'utf8')) as Fixture;
}

/** Writes immutable authored SQL and the model snapshot in the app-owned release layout. */
async function writeRelease(directory: string, model: typeof OldNote, sources: Source[]): Promise<void> {
	const migrations = join(directory, 'migrations');
	await mkdir(migrations, { recursive: true });
	const snapshot = join(directory, 'schema.snapshot.json');
	await writeFile(snapshot, serializeSchemaSnapshot(collectModelSchema([model], mariaDbDialect)));
	for (const step of sources) {
		const up = `export async function up(db) { await db.raw(${JSON.stringify(step.up)}); }`;
		const down = step.down
			? `export async function down(db) { await db.raw(${JSON.stringify(step.down)}); }`
			: 'export function down() { throw new Error("No authored reversal"); }';
		await writeFile(join(migrations, `${step.id}.mjs`), [
			'export const phase = "expand";', 'export const config = { transaction: false };', up, down,
		].join('\n'));
	}
}

/** Opens the app's source using a standalone migration manager for the direct SQL contract. */
async function release(
	db: Knex, root: string, version: string, model: typeof OldNote, sources: Source[],
): Promise<DatabaseMigrationManager> {
	const directory = join(root, version);
	await writeRelease(directory, model, sources);
	return new DatabaseMigrationManager({
		db,
		models: [model],
		dialect: mariaDbDialect,
		migrationsDirectory: join(directory, 'migrations'),
		snapshotFile: join(directory, 'schema.snapshot.json'),
		migrationTableName: 'portable_ledger',
		loadExtensions: ['.mjs'],
		migrationExtension: '.mjs',
		environment: 'test',
	});
}

/** Compares the two old-format records after forward and reverse migration. */
async function expectTitles(db: Knex, fixture: Fixture): Promise<void> {
	const rows = await db(fixture.table).select('id', 'title').orderBy('id');
	expect(rows.map(row => ({ id: Number(row.id), title: row.title }))).toEqual([fixture.existing, fixture.olderWriter]);
}

/** Executes the same original schema, expansion, old writer and reversal as the native editions. */
it('verifies the shared migration upgrade and authored rollback', async () => {
	const fixture = await readFixture();
	expect(fixture.version).toBe(1);
	expect(fixture.table).toBe(OldNote.table);
	const directory = await mkdtemp(join(tmpdir(), 'db3-upgrade-contract-'));
	try {
		const { db, destroy } = await createGeneratedTestDatabase('shared_migration');
		try {
			const v1 = await release(db, directory, 'v1', OldNote, [fixture.initial]);
			const v2 = await release(db, directory, 'v2', ExpandedNote, [fixture.initial, fixture.expand]);
			expect((await v1.status()).migrations.pending).toEqual([`${fixture.initial.id}.mjs`]);
			expect(await db.schema.hasTable('portable_ledger')).toBe(false);
			expect((await v1.migrate()).applied).toEqual([`${fixture.initial.id}.mjs`]);
			await new OldNote(fixture.existing, { db }).save();

			expect((await v2.migrate()).applied).toEqual([`${fixture.expand.id}.mjs`]);
			expect((await v2.migrate()).applied).toEqual([]);
			expect(await v1.check()).toMatchObject({ matches: false, compatible: true });
			await new OldNote(fixture.olderWriter, { db }).save();
			await expectTitles(db, fixture);
			const row = await ExpandedNote.query(db).wherePk(fixture.existing.id).firstOrFail();
			expect(row.editorNote).toBeNull();
			row.editorNote = fixture.annotation;
			await row.save();

			expect((await v2.rollback()).reverted).toEqual([`${fixture.expand.id}.mjs`]);
			expect(await db.schema.hasColumn(fixture.table, 'editor_note')).toBe(false);
			await expectTitles(db, fixture);
			expect((await v2.migrate()).applied).toEqual([`${fixture.expand.id}.mjs`]);
			await expectTitles(db, fixture);
		} finally {
			await destroy();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

/** Verifies immutable authored reversal and reinstallation through the feature catalogue. */
it('reverses the shared Notes migration through offline app maintenance', async () => {
	const fixture = await readFixture();
	const directory = await mkdtemp(join(tmpdir(), 'db3-app-reversal-contract-'));
	try {
		const { db, destroy } = await createGeneratedTestDatabase('shared_app_reversal');
		const hosts: App[] = [];
		const id = 'portable_migration';
		/** Mounts a detached app release on the disposable schema using the real installation API. */
		async function appRelease(version: string, model: typeof OldNote, sources: Source[]) {
			const source = join(directory, version);
			await writeRelease(source, model, sources);
			const app = new App({
				db,
				apps: {
					[id]: defineSubApp({
						manifest: { id, name: 'Portable Notes', version },
						create: () => ({ label: 'Portable Notes' }),
						database: { models: [model], directory: pathToFileURL(`${source}/`) },
					}),
				},
			});
			hosts.push(app);
			return app.apps;
		}
		try {
			const previous = await appRelease('1.0.0', OldNote, [fixture.initial]);
			await previous.install(id);
			await new OldNote(fixture.existing, { db }).save();
			const current = await appRelease('1.1.0', ExpandedNote, [fixture.initial, fixture.expand]);
			await current.install(id);
			await new OldNote(fixture.olderWriter, { db }).save();
			await current.boot();
			await expect(current.rollback(id)).rejects.toThrow('Stop app runtimes');
			await current.close();
			await expect(current.rollback(id)).rejects.toThrow('Disable the app');
			await current.uninstall(id);
			expect(await db.schema.hasColumn(fixture.table, 'editor_note')).toBe(true);

			const asset = join(directory, '1.1.0', 'migrations', `${fixture.expand.id}.mjs`);
			const original = await readFile(asset, 'utf8');
			await writeFile(asset, original + '\n// Changed after installation\n');
			await expect(current.rollback(id)).rejects.toThrow('Immutable migration');
			await writeFile(asset, original);
			expect((await current.rollback(id)).reverted).toEqual([`${fixture.expand.id}.mjs`]);
			expect(await db.schema.hasColumn(fixture.table, 'editor_note')).toBe(false);
			expect((await current.describe()).find(app => app.manifest.id === id)?.state).toBe('failed');
			await expectTitles(db, fixture);

			await current.install(id);
			expect((await current.describe()).find(app => app.manifest.id === id)?.state).toBe('enabled');
			await expectTitles(db, fixture);
		} finally {
			try { for (const app of hosts.reverse()) await app.close(); }
			finally { await destroy(); }
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
