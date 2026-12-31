import {
	access,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	unlink,
	writeFile,
} from 'node:fs/promises';
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
} from 'node:path';
import type { Knex } from 'knex';
import type {
	DatabaseCheckResult,
	DatabaseMigrationManagerOptions,
	DatabaseMigrationState,
	DatabaseMigrationStatus,
	DatabaseSyncResult,
	MakeMigrationOptions,
	MakeMigrationResult,
	MigrateOptions,
	MigrateResult,
	RollbackResult,
	SafeSchemaChange,
	SchemaMigrationPlan,
	SchemaSnapshot,
} from './contracts';
import { inspectDatabaseSchema } from './DatabaseSchemaInspector';
import {
	DatabaseMigrationBaselineError,
	DatabaseMigrationLockError,
	DatabaseMigrationOrderError,
	DatabaseMigrationSourceGenerationError,
} from './errors';
import { readDropsRetired, readMigrationPhase, readRetiredSchema, type MigrationPhase } from './MigrationPhase';
import { renderKnexMigration, type MigrationRemoval } from './renderKnexMigration';
import { collectModelSchema } from './ModelSchemaCollector';
import { writeFieldSettings } from './FieldSettingsWriter';
import { diffSchemaSnapshots } from './SchemaDiffer';
import { planHasOnlyPromotableDestructiveChanges, promoteDestructiveSchemaChanges } from './promoteDestructiveSchemaChanges';
import {
	emptySchemaSnapshot,
	parseSchemaSnapshot,
	serializeSchemaSnapshot,
} from './SchemaSnapshotSerializer';

const DEFAULT_MIGRATION_TABLE = 'knex_migrations';
const DEFAULT_LOAD_EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs'] as const;

/**
 * Reusable application-configured model migration service.
 *
 * CLI commands, development HTTP actions, and deployment scripts should call
 * this service rather than duplicating model collection or Knex execution.
 */
export class DatabaseMigrationManager {
	readonly #options: Required<Pick<
		DatabaseMigrationManagerOptions,
		'migrationTableName' | 'loadExtensions' | 'migrationExtension' | 'environment' | 'generationLockFile' | 'now'
	>> & DatabaseMigrationManagerOptions;

	/**
	 * Creates a migration manager with app-owned models, paths, and ledger name.
	 *
	 * @param options - Database connection, model registry, and absolute source paths.
	 */
	constructor(options: DatabaseMigrationManagerOptions) {
		assertAbsolutePath(options.migrationsDirectory, 'migrationsDirectory');
		assertAbsolutePath(options.snapshotFile, 'snapshotFile');

		const generationLockFile = options.generationLockFile
			?? `${options.snapshotFile}.lock`;

		assertAbsolutePath(generationLockFile, 'generationLockFile');

		if (options.dialect.name !== 'mariadb') {
			throw new Error('Generated database migrations currently support MariaDB only.');
		}

		this.#options = {
			...options,
			models: [...options.models],
			migrationTableName: options.migrationTableName ?? DEFAULT_MIGRATION_TABLE,
			migrationExtension: options.migrationExtension ?? '.ts',
			loadExtensions: options.loadExtensions ?? DEFAULT_LOAD_EXTENSIONS,
			environment: options.environment ?? process.env.NODE_ENV ?? 'development',
			generationLockFile,
			now: options.now ?? (() => new Date()),
		};
	}

	/**
	 * Returns model, snapshot, live database, and Knex migration status without
	 * creating the Knex migration ledger.
	 *
	 * @returns Structured status suitable for CLI or development UI rendering.
	 */
	async status(): Promise<DatabaseMigrationStatus> {
		const desired = this.#collectModels();
		const snapshot = await this.#readSnapshot();
		const generationPlan = diffSchemaSnapshots(
			snapshot ?? emptySchemaSnapshot(this.#options.dialect.name),
			desired,
		);
		const database = await inspectDatabaseSchema(
			this.#options.db,
			desired,
			this.#options.dialect,
		);
		const databasePlan = diffSchemaSnapshots(database, desired);

		return {
			snapshotExists: snapshot !== null,
			modelsMatchSnapshot: !planHasChanges(generationPlan),
			databaseMatchesModels: !planHasChanges(databasePlan),
			generationPlan,
			databasePlan,
			migrations: await this.#readMigrationState(),
		};
	}

	/**
	 * Checks the live model-owned database subset against current models.
	 *
	 * Extra columns and tables are ignored to preserve additive blue/green
	 * compatibility, while missing or incompatible requirements are reported.
	 *
	 * @returns Structured database compatibility result.
	 */
	async check(): Promise<DatabaseCheckResult> {
		const desired = this.#collectModels();
		const snapshot = await this.#readSnapshot();
		const database = await inspectDatabaseSchema(
			this.#options.db,
			desired,
			this.#options.dialect,
		);
		const plan = diffSchemaSnapshots(database, desired);
		const snapshotPlan = diffSchemaSnapshots(
			snapshot ?? emptySchemaSnapshot(this.#options.dialect.name),
			desired,
		);
		const migrations = await this.#readMigrationState();
		const schemaMatches = !planHasChanges(plan);
		const modelsMatchSnapshot = snapshot !== null
			&& !planHasChanges(snapshotPlan);
		const ready = modelsMatchSnapshot && migrations.pending.length === 0;

		return {
			schemaMatches,
			modelsMatchSnapshot,
			matches: ready && schemaMatches && migrations.missingFiles.length === 0,
			// A newer release may have added tables, columns, indexes or comments.
			compatible: ready
				// A newer release may have made a column optional while retiring it; this code still writes it.
				&& plan.blockedChanges.every(change => change.operation === 'tighten_column_nullability')
				&& plan.safeChanges.every(isCommentChange)
				&& migrations.missingFiles.every(file => migrations.newerExpand.includes(file)),
			plan,
			snapshotPlan,
			migrations,
		};
	}

	/**
	 * Generates a frozen migration and advances the committed snapshot when
	 * current models contain only supported changes.
	 *
	 * @param options - Optional human-readable migration name.
	 * @returns Generation result including blocked changes or written file path.
	 */
	async makeMigration(
		options: MakeMigrationOptions = {},
	): Promise<MakeMigrationResult> {
		this.#assertSourceGenerationAllowed();

		return await this.#withGenerationLock(async () => {
			return await this.#makeMigrationUnlocked(options);
		});
	}

	/**
	 * Applies pending committed migrations through Knex's ledger and lock.
	 *
	 * @param options - Optional matching-database baseline policy.
	 * @returns Applied migration names, batch, and optional baselined filenames.
	 */
	async migrate(options: MigrateOptions = {}): Promise<MigrateResult> {
		await this.preflight();
		const baselined = options.baselineIfMatching
			? await this.#baselinePendingMigrationsIfMatching()
			: null;
		const result = await this.#options.db.migrate.latest(this.#knexConfig());
		await this.#recordPhases();
		const batch = Array.isArray(result) && typeof result[0] === 'number'
			? result[0]
			: null;
		const applied = Array.isArray(result) && Array.isArray(result[1])
			? result[1].map(String)
			: [];

		return {
			applied,
			batch,
			baselined,
		};
	}

	/**
	 * Saves the models' field settings (labels, types, choices, links) as code-owned rows in
	 * `db3_tables`, which db3 Cloud's Database view reads to show forms and linked rows.
	 *
	 * @returns How many tables were written.
	 */
	async writeFieldSettings(): Promise<number> {
		return writeFieldSettings(this.#options.db, this.#options.models);
	}

	/** Runs the latest committed migration's own down function. The caller must quiesce consumers first. */
	async rollback(): Promise<RollbackResult> {
		const [batch, names] = await this.#options.db.migrate.down({
			...this.#knexConfig(),
			/** Checks the actual selected migration while Knex owns the ledger lock. */
			beforeEach: async (connection, [migration]) => {
				if (!await this.#baselineSchema(connection).hasTable(this.#baselineTableName())) return;
				if (!migration || typeof migration !== 'object' || !('file' in migration) || typeof migration.file !== 'string') {
					throw new Error('Could not verify the migration selected for reversal.');
				}
				if (await this.#baselineQuery(connection).where('name', migration.file).first('name')) {
					throw new Error('Adopted migrations are forward-only.');
				}
			},
		});
		return { reverted: names.map(String), batch: typeof batch === 'number' ? batch : null };
	}

	/**
	 * Runs the development convenience flow under one generation lock.
	 *
	 * A blocked model diff returns immediately without applying migrations. A
	 * successful flow always finishes with a live database compatibility check.
	 *
	 * @param options - Optional human-readable generated migration name.
	 * @returns Structured make, migrate, and check results.
	 */
	async sync(options: MakeMigrationOptions = {}): Promise<DatabaseSyncResult> {
		this.#assertSourceGenerationAllowed();

		return await this.#withGenerationLock(async () => {
			const make = await this.#makeMigrationUnlocked(options);

			if (make.blocked) {
				return {
					make,
					migrate: null,
					check: null,
				};
			}

			const migrate = await this.migrate({ baselineIfMatching: true });
			const check = await this.check();

			return { make, migrate, check };
		});
	}

	/**
	 * Performs source generation while the caller owns the cross-process lock.
	 *
	 * @param options - Optional human-readable migration name.
	 * @returns Generation result including blocked changes or written file path.
	 */
	async #makeMigrationUnlocked(
		options: MakeMigrationOptions,
	): Promise<MakeMigrationResult> {
		const desired = this.#collectModels();
		const snapshot = await this.#readSnapshot();
		const previous = snapshot ?? emptySchemaSnapshot(this.#options.dialect.name);
		const rawPlan = diffSchemaSnapshots(previous, desired);

		if (options.dropRetired) return await this.#makeDropRetiredMigration(options, rawPlan, previous);
		if (options.retire && planHasOnlyPromotableDestructiveChanges(rawPlan)) {
			return await this.#writeMigration(options, ...retirePlan(rawPlan, previous), desired);
		}

		const destructive = options.allowDestructive
			? promoteDestructiveSchemaChanges(rawPlan)
			: rawPlan;
		const plan = options.addUniqueIndexes
			? promoteUniqueIndexes(destructive, desired)
			: destructive;

		if (plan.blockedChanges.length > 0) {
			return {
				generated: false,
				blocked: true,
				file: null,
				plan: rawPlan,
			};
		}

		if (plan.safeChanges.length === 0) {
			if (!snapshot) {
				await writeSnapshotAtomically(this.#options.snapshotFile, desired);
			}

			return {
				generated: false,
				blocked: false,
				file: null,
				plan,
			};
		}

		return await this.#writeMigration(options, plan, {}, desired);
	}

	/**
	 * Writes one migration file and advances the snapshot to `desired`.
	 *
	 * @param options - Optional human-readable migration name.
	 * @param plan - Renderable plan.
	 * @param removal - Retired or dropped-retired metadata for the file.
	 * @param desired - Snapshot the file leads to.
	 * @returns Generation result with the written file.
	 */
	async #writeMigration(
		options: MakeMigrationOptions,
		plan: SchemaMigrationPlan,
		removal: MigrationRemoval,
		desired: SchemaSnapshot,
	): Promise<MakeMigrationResult> {
		const name = migrationName(options.name ?? (removal.retired ? 'retire_schema' : removal.dropsRetired ? 'drop_retired_schema' : undefined), plan);
		const timestamp = nextMigrationTimestamp(this.#options.now(), await this.#readMigrationFiles());
		const file = join(
			this.#options.migrationsDirectory,
			`${timestamp}_${name}${this.#options.migrationExtension}`,
		);
		const source = renderKnexMigration(plan, this.#options.migrationExtension === '.mjs' ? 'javascript' : 'typescript', removal);

		await writeMigrationAndSnapshotAtomically(
			file,
			source,
			this.#options.snapshotFile,
			desired,
		);

		return {
			generated: true,
			blocked: false,
			file,
			plan,
		};
	}

	/**
	 * Generates the drops for schema that earlier retire migrations recorded and no
	 * later migration dropped yet. The snapshot does not change: models already
	 * stopped using those objects when they were retired.
	 *
	 * @param options - Optional human-readable migration name.
	 * @param rawPlan - Model changes since the snapshot; these must be generated first.
	 * @param snapshot - Current committed snapshot.
	 * @returns Generation result; not generated when nothing is outstanding.
	 */
	async #makeDropRetiredMigration(
		options: MakeMigrationOptions,
		rawPlan: SchemaMigrationPlan,
		snapshot: SchemaSnapshot,
	): Promise<MakeMigrationResult> {
		if (planHasChanges(rawPlan)) return { generated: false, blocked: true, file: null, plan: rawPlan };
		const retired = new Map<string, SafeSchemaChange[]>();
		const dropped = new Set<string>();
		for (const file of await this.#readMigrationFiles()) {
			const source = await readFile(join(this.#options.migrationsDirectory, file), 'utf8');
			const changes = readRetiredSchema(source);
			if (changes.length > 0) retired.set(file, changes);
			for (const retireFile of readDropsRetired(source)) dropped.add(retireFile);
		}
		const outstanding = [...retired.keys()].filter(file => !dropped.has(file));
		const plan: SchemaMigrationPlan = { ...rawPlan, safeChanges: outstanding.flatMap(file => retired.get(file)!) };
		if (plan.safeChanges.length === 0) return { generated: false, blocked: false, file: null, plan };
		return await this.#writeMigration(options, plan, { dropsRetired: outstanding }, snapshot);
	}

	/**
	 * Collects the current app model registry as a normalized snapshot.
	 *
	 * @returns Current desired database state.
	 */
	#collectModels(): SchemaSnapshot {
		return collectModelSchema(this.#options.models, this.#options.dialect);
	}

	/**
	 * Reads the committed desired snapshot when one exists.
	 *
	 * @returns Parsed snapshot or null before the first generation.
	 */
	async #readSnapshot(): Promise<SchemaSnapshot | null> {
		try {
			return parseSchemaSnapshot(
				await readFile(this.#options.snapshotFile, 'utf8'),
			);
		} catch (error) {
			if (isNodeError(error, 'ENOENT')) return null;

			throw error;
		}
	}

	/**
	 * Reads migration files and any existing Knex ledger without causing Knex to
	 * create its ledger tables as a side effect.
	 *
	 * @returns Completed, pending, and corrupt missing-file migration names.
	 */
	async #readMigrationState(): Promise<DatabaseMigrationState> {
		const files = await this.#readMigrationFiles();
		const completed = await this.#readCompletedMigrations();
		const fileSet = new Set(files);
		const completedSet = new Set(completed);

		const missingFiles = completed.filter(file => !fileSet.has(file));
		const phases = missingFiles.length > 0 ? await this.#readRecordedPhases() : new Map<string, MigrationPhase>();

		const pending = files.filter(file => !completedSet.has(file));
		const pendingContract: string[] = [];
		for (const file of pending) {
			if (readMigrationPhase(await readFile(join(this.#options.migrationsDirectory, file), 'utf8')) === 'contract') pendingContract.push(file);
		}

		return {
			completed,
			pending,
			pendingContract,
			missingFiles,
			newerExpand: missingFiles.filter(file => phases.get(file) === 'expand'),
		};
	}

	/**
	 * Checks pending migrations may run, without running them. Refuses to drop
	 * retired schema in the same run that retires it on a database already in use:
	 * the release before the retire may still be live and use it. A database with
	 * no applied migrations has no such release and runs everything.
	 */
	async preflight(): Promise<void> {
		const { completed, pending } = await this.#readMigrationState();
		if (completed.length === 0) return;
		const done = new Set(completed);
		for (const file of pending) {
			const waiting = readDropsRetired(await readFile(join(this.#options.migrationsDirectory, file), 'utf8')).filter(retire => !done.has(retire));
			if (waiting.length > 0) throw new DatabaseMigrationOrderError(file, waiting);
		}
	}

	/**
	 * Records the declared phase of every applied migration file beside the Knex
	 * ledger, so an older release without those files can still tell whether
	 * they only added schema. Existing rows are left as first recorded.
	 */
	async #recordPhases(): Promise<void> {
		const completed = new Set(await this.#readCompletedMigrations());
		const files = (await this.#readMigrationFiles()).filter(file => completed.has(file));
		if (files.length === 0) return;
		const table = this.#phaseTableName();
		const schema = this.#options.migrationSchemaName
			? this.#options.db.schema.withSchema(this.#options.migrationSchemaName)
			: this.#options.db.schema;
		if (!(await schema.hasTable(table))) {
			await schema.createTable(table, columns => {
				columns.string('name', 255).primary();
				columns.string('phase', 16).notNullable();
			});
		}
		const rows = await Promise.all(files.map(async name => ({
			name,
			phase: readMigrationPhase(await readFile(join(this.#options.migrationsDirectory, name), 'utf8')),
		})));
		await this.#phaseQuery().insert(rows).onConflict('name').ignore();
	}

	/**
	 * Reads recorded migration phases without creating the phase table.
	 *
	 * @returns Phase by migration name.
	 */
	async #readRecordedPhases(): Promise<Map<string, MigrationPhase>> {
		const schema = this.#options.migrationSchemaName
			? this.#options.db.schema.withSchema(this.#options.migrationSchemaName)
			: this.#options.db.schema;
		if (!(await schema.hasTable(this.#phaseTableName()))) return new Map();
		const rows = await this.#phaseQuery().select('name', 'phase');
		return new Map(rows.map((row: { name: string; phase: string }) => [String(row.name), row.phase === 'expand' ? 'expand' : 'contract'] as const));
	}

	/** Phase table named after the ledger, like Knex's `_lock` table. */
	#phaseTableName(): string {
		return `${this.#options.migrationTableName}_phases`;
	}

	/** Query builder for the phase table in the ledger's schema. */
	#phaseQuery(): Knex.QueryBuilder<{ name: string; phase: string }> {
		return this.#options.migrationSchemaName
			? this.#options.db.withSchema(this.#options.migrationSchemaName).from(this.#phaseTableName())
			: this.#options.db(this.#phaseTableName());
	}

	/**
	 * Adopts pending migrations when an existing untracked database exactly
	 * satisfies the committed schema snapshot.
	 *
	 * Empty databases execute migration DDL normally. A partial or mismatching
	 * database raises a structured baseline error instead of guessing. Once a
	 * second permanent migration exists, local databases that never recorded the
	 * initial ledger entry still need this path — matching against the snapshot
	 * end-state baselines every pending file without replaying create-table DDL.
	 *
	 * @returns Baselined filenames, or null when normal migration should proceed.
	 */
	async #baselinePendingMigrationsIfMatching(): Promise<string[] | null> {
		const state = await this.#readMigrationState();

		if (
			state.completed.length > 0
			|| state.pending.length === 0
			|| state.missingFiles.length > 0
		) {
			return null;
		}

		const snapshot = await this.#readSnapshot();

		if (!snapshot) {
			throw new Error('Cannot baseline a database without a committed schema snapshot.');
		}

		const database = await inspectDatabaseSchema(
			this.#options.db,
			snapshot,
			this.#options.dialect,
		);

		if (database.tables.length === 0) {
			return null;
		}

		const plan = diffSchemaSnapshots(database, snapshot);

		if (planHasChanges(plan)) {
			throw new DatabaseMigrationBaselineError(plan);
		}

		const namespace = this.#options.migrationSchemaName;
		const marker = this.#baselineTableName();
		await this.#options.db.raw(`CREATE TABLE IF NOT EXISTS ${namespace ? '??.??' : '??'} (
			name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY
		) ENGINE=InnoDB`, namespace ? [namespace, marker] : [marker]);
		const {
			directory: _directory,
			loadExtensions: _loadExtensions,
			...baselineConfig
		} = this.#knexConfig();

		const [, names] = await this.#options.db.migrate.latest({
			...baselineConfig,
			// The baseline only writes metadata. Each fence and Knex receipt can
			// commit together in one transaction, unlike ordinary MariaDB DDL.
			disableTransactions: false,
			/** Revalidates the schema and first-install state after owning the ledger lock. */
			beforeAll: async (connection, pending) => {
				if (pending.length === 0) return;
				if ((await this.#readCompletedMigrations(connection)).length > 0) {
					throw new Error('The migration ledger changed while preparing the baseline. Retry migration.');
				}
				const live = await inspectDatabaseSchema(connection, snapshot, this.#options.dialect);
				const changes = diffSchemaSnapshots(live, snapshot);
				if (planHasChanges(changes)) throw new DatabaseMigrationBaselineError(changes);
			},
			migrationSource: new NoopMigrationSource(state.pending, async (connection, name) => {
				await this.#baselineQuery(connection).insert({ name });
			}),
		});
		await this.#recordPhases();

		return (names as unknown[]).map(String);
	}

	/** Names the durable rollback fences alongside the migration ledger. */
	#baselineTableName(): string {
		return `${this.#options.migrationTableName}_baselines`;
	}

	/** Selects the ledger's optional database namespace on the active connection. */
	#baselineSchema(connection: Knex): Knex.SchemaBuilder {
		const namespace = this.#options.migrationSchemaName;
		return namespace ? connection.schema.withSchema(namespace) : connection.schema;
	}

	/** Uses the active migration transaction for every baseline marker read and write. */
	#baselineQuery(connection: Knex): Knex.QueryBuilder<{ name: string }> {
		const table = this.#baselineTableName();
		const namespace = this.#options.migrationSchemaName;
		return namespace ? connection.withSchema(namespace).from(table) : connection(table);
	}

	/**
	 * Returns permanent migration filenames accepted by configured extensions.
	 *
	 * @returns Lexically sorted migration basenames.
	 */
	async #readMigrationFiles(): Promise<string[]> {
		try {
			const entries = await readdir(this.#options.migrationsDirectory, {
				withFileTypes: true,
			});
			const extensions = new Set(this.#options.loadExtensions);

			return entries
				.filter(entry => entry.isFile() && extensions.has(extname(entry.name)))
				.map(entry => entry.name)
				.sort();
		} catch (error) {
			if (isNodeError(error, 'ENOENT')) return [];

			throw error;
		}
	}

	/**
	 * Reads completed migration names when the app's Knex ledger already exists.
	 *
	 * @returns Ordered completed migration names.
	 */
	async #readCompletedMigrations(db = this.#options.db): Promise<string[]> {
		const schema = this.#options.migrationSchemaName
			? db.schema.withSchema(this.#options.migrationSchemaName)
			: db.schema;
		const exists = await schema.hasTable(this.#options.migrationTableName);

		if (!exists) return [];

		const query = this.#options.migrationSchemaName
			? db
				.withSchema(this.#options.migrationSchemaName)
				.from<{ name: unknown }>(this.#options.migrationTableName)
			: db<{ name: unknown }>(this.#options.migrationTableName);
		const rows = await query.select('name').orderBy('id');

		return rows.map(row => String(row.name));
	}

	/**
	 * Returns the shared Knex migration configuration used by every execution.
	 *
	 * @returns Knex directory, ledger, extension, and MariaDB transaction policy.
	 */
	#knexConfig(): Knex.MigratorConfig {
		return {
			directory: this.#options.migrationsDirectory,
			tableName: this.#options.migrationTableName,
			schemaName: this.#options.migrationSchemaName,
			loadExtensions: this.#options.loadExtensions,
			disableTransactions: true,
		};
	}

	/**
	 * Rejects all source-writing entry points in a production environment.
	 */
	#assertSourceGenerationAllowed(): void {
		if (this.#options.environment.trim().toLowerCase() === 'production') {
			throw new DatabaseMigrationSourceGenerationError();
		}
	}

	/**
	 * Acquires and releases the app's cross-process source-generation lock.
	 *
	 * @param callback - Generation work that must have exclusive filesystem access.
	 * @returns Callback result.
	 */
	async #withGenerationLock<TResult>(
		callback: () => Promise<TResult>,
	): Promise<TResult> {
		await mkdir(dirname(this.#options.generationLockFile), { recursive: true });

		let handle;

		try {
			handle = await open(this.#options.generationLockFile, 'wx');
			await handle.writeFile(JSON.stringify({
				pid: process.pid,
				createdAt: new Date().toISOString(),
			}));
		} catch (error) {
			if (handle) {
				await handle.close().catch(() => undefined);
				await unlink(this.#options.generationLockFile).catch(() => undefined);
			}

			if (isNodeError(error, 'EEXIST')) {
				throw new DatabaseMigrationLockError(this.#options.generationLockFile);
			}

			throw error;
		}

		try {
			return await callback();
		} finally {
			await handle.close();
			await unlink(this.#options.generationLockFile).catch(error => {
				if (!isNodeError(error, 'ENOENT')) throw error;
			});
		}
	}
}

/**
 * Knex migration source that records matching migrations while intentionally
 * performing no schema DDL.
 */
class NoopMigrationSource implements Knex.MigrationSource<string> {
	readonly #migrationNames: readonly string[];

	/**
	 * Creates a baseline migration source for one or more pending filenames.
	 *
	 * @param migrationNames - Permanent migration filenames to record as complete.
	 */
	constructor(migrationNames: readonly string[], private readonly record: (connection: Knex, name: string) => Promise<void>) {
		this.#migrationNames = [...migrationNames];
	}

	/**
	 * Returns the pending migration names being baselined.
	 *
	 * @returns Migration collection.
	 */
	async getMigrations(): Promise<string[]> {
		return [...this.#migrationNames];
	}

	/**
	 * Returns the stable Knex ledger name for one source entry.
	 *
	 * @param migration - Source entry.
	 * @returns Knex ledger filename.
	 */
	getMigrationName(migration: string): string {
		return migration;
	}

	/**
	 * Returns a no-op migration used only after an exact live schema match.
	 *
	 * @returns Knex-compatible migration implementation.
	 */
	async getMigration(name: string): Promise<Knex.Migration> {
		return {
			/**
			 * Stores the rollback fence in the same transaction as the application ledger.
			 */
			up: connection => this.record(connection, name),

			/**
			 * Refuses rollback of an adopted database baseline.
			 *
			 * @returns Promise that always rejects without changing the database.
			 */
			async down(): Promise<void> {
				throw new Error('Database baselines are forward-only.');
			},
		};
	}
}

/**
 * Turns removals into a retire plan: no drops run, required retired columns become optional.
 *
 * @param rawPlan - Model changes whose blocked changes are all removals.
 * @param previous - Snapshot before the change, holding the retired column definitions.
 * @returns Renderable plan and the retired drops to record.
 */
function retirePlan(rawPlan: SchemaMigrationPlan, previous: SchemaSnapshot): [SchemaMigrationPlan, MigrationRemoval] {
	const retired = promoteDestructiveSchemaChanges(rawPlan).safeChanges.filter(change => change.kind.startsWith('drop_'));
	// This release stops writing a retired column, so a required one without a default must accept NULL.
	const optional = retired.flatMap((change): SafeSchemaChange[] => {
		if (change.kind !== 'drop_column') return [];
		const column = previous.tables.find(table => table.name === change.tableName)?.columns.find(candidate => candidate.name === change.columnName);
		if (!column || column.nullable || column.primary || column.default !== undefined) return [];
		return [{ kind: 'alter_column', tableName: change.tableName, column: { ...column, nullable: true }, alterType: false, alterNullable: true, alterComment: false, alterDefault: false, description: `Make retired ${change.tableName}.${column.name} optional.` }];
	});
	return [{ ...rawPlan, safeChanges: [...rawPlan.safeChanges, ...optional], blockedChanges: [] }, { retired }];
}

/**
 * Reports whether a schema plan contains any safe or blocked difference.
 *
 * @param plan - Pure schema comparison result.
 * @returns True when snapshots do not match.
 */
function planHasChanges(plan: SchemaMigrationPlan): boolean {
	return plan.safeChanges.length > 0 || plan.blockedChanges.length > 0;
}

/**
 * Reports a difference that only edits presentation comments.
 *
 * @param change - Difference between the live schema and current models.
 * @returns True when the change touches nothing but a comment.
 */
function isCommentChange(change: SafeSchemaChange): boolean {
	return change.kind === 'alter_table_comment'
		|| (change.kind === 'alter_column' && !change.alterType && !change.alterNullable && !change.alterDefault);
}

/**
 * Writes one generated migration and its new snapshot as a coordinated pair.
 *
 * Temporary files are fully written before either destination is renamed. If
 * advancing the snapshot fails after the migration rename, the new migration
 * is removed so the committed lineage cannot be left half-advanced.
 *
 * @param migrationFile - Final absolute migration filename.
 * @param source - Frozen TypeScript migration source.
 * @param snapshotFile - Final absolute snapshot filename.
 * @param snapshot - New desired schema snapshot.
 */
async function writeMigrationAndSnapshotAtomically(
	migrationFile: string,
	source: string,
	snapshotFile: string,
	snapshot: SchemaSnapshot,
): Promise<void> {
	await mkdir(dirname(migrationFile), { recursive: true });
	await mkdir(dirname(snapshotFile), { recursive: true });

	const migrationTemporary = temporaryFileName(migrationFile);
	const snapshotTemporary = temporaryFileName(snapshotFile);
	let migrationMoved = false;

	try {
		await access(migrationFile).then(
			() => {
				throw new Error(`Migration file already exists: ${migrationFile}`);
			},
			() => undefined,
		);
		await Promise.all([
			writeFile(migrationTemporary, source, { encoding: 'utf8', flag: 'wx' }),
			writeFile(snapshotTemporary, serializeSchemaSnapshot(snapshot), {
				encoding: 'utf8',
				flag: 'wx',
			}),
		]);
		await rename(migrationTemporary, migrationFile);
		migrationMoved = true;
		await rename(snapshotTemporary, snapshotFile);
	} catch (error) {
		if (migrationMoved) {
			await unlink(migrationFile).catch(() => undefined);
		}

		throw error;
	} finally {
		await Promise.all([
			unlink(migrationTemporary).catch(() => undefined),
			unlink(snapshotTemporary).catch(() => undefined),
		]);
	}
}

/**
 * Writes a snapshot through a same-directory temporary file and atomic rename.
 *
 * @param snapshotFile - Final absolute snapshot filename.
 * @param snapshot - New desired schema snapshot.
 */
async function writeSnapshotAtomically(
	snapshotFile: string,
	snapshot: SchemaSnapshot,
): Promise<void> {
	await mkdir(dirname(snapshotFile), { recursive: true });

	const temporary = temporaryFileName(snapshotFile);

	try {
		await writeFile(temporary, serializeSchemaSnapshot(snapshot), {
			encoding: 'utf8',
			flag: 'wx',
		});
		await rename(temporary, snapshotFile);
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
}

/**
 * Creates a process-specific same-directory temporary filename.
 *
 * @param file - Final destination path.
 * @returns Temporary filename safe for atomic rename.
 */
function temporaryFileName(file: string): string {
	return join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
}

/**
 * Produces a sortable UTC timestamp used by Knex migration filenames.
 *
 * @param date - Generation time.
 * @returns Compact YYYYMMDDHHmmss timestamp.
 */
function formatMigrationTimestamp(date: Date): string {
	if (!Number.isFinite(date.getTime())) {
		throw new Error('Migration generation clock returned an invalid date.');
	}

	return date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** Appends new generated migrations after their predecessors even when the generation clock repeats. */
function nextMigrationTimestamp(now: Date, migrations: readonly string[]): string {
	const timestamp = formatMigrationTimestamp(now);
	let latest = '';
	for (const file of migrations) {
		const candidate = /^([0-9]{14})_/.exec(file)?.[1];
		if (candidate && candidate > latest) latest = candidate;
	}
	if (timestamp > latest) return timestamp;
	const [year, month, day, hour, minute, second] = [latest.slice(0, 4), ...latest.slice(4).match(/../g)!];
	const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
	if (!Number.isFinite(date.getTime()) || formatMigrationTimestamp(date) !== latest) {
		throw new Error(`Invalid timestamp prefix on migration ${latest}.`);
	}
	return formatMigrationTimestamp(new Date(date.getTime() + 1000));
}

/**
 * Resolves a supplied or inferred migration name to a safe filename slug.
 *
 * @param requested - Optional caller-provided migration name.
 * @param plan - Schema plan used for deterministic name inference.
 * @returns Lower-case underscore-separated filename segment.
 */
function migrationName(
	requested: string | undefined,
	plan: SchemaMigrationPlan,
): string {
	const inferred = requested?.trim() || inferMigrationName(plan);
	const slug = inferred
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');

	if (!slug) {
		throw new Error('Migration name must contain at least one letter or number.');
	}

	return slug;
}

/**
 * Infers a concise filename from a simple migration plan.
 *
 * @param plan - Safe non-empty migration plan.
 * @returns Human-readable migration name.
 */
function inferMigrationName(plan: SchemaMigrationPlan): string {
	if (plan.safeChanges.length === 1) {
		const change = plan.safeChanges[0];

		if (change?.kind === 'create_table') {
			return `create_${change.table.name}`;
		}

		if (change?.kind === 'add_column') {
			return `add_${change.column.name}_to_${change.tableName}`;
		}
	}

	return 'update_database_schema';
}

/**
 * Validates that app-owned source locations do not depend on process cwd.
 *
 * @param value - Configured path.
 * @param option - Configuration field included in validation errors.
 */
function assertAbsolutePath(value: string, option: string): void {
	if (!isAbsolute(value)) {
		throw new Error(`${option} must be an absolute path.`);
	}
}

/**
 * Narrows a Node filesystem error to a specific code.
 *
 * @param error - Unknown caught error.
 * @param code - Expected Node error code.
 * @returns True when the error exposes the requested code.
 */
function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
	return error instanceof Error
		&& 'code' in error
		&& (error as NodeJS.ErrnoException).code === code;
}

/**
 * Turns reviewed unique indexes on existing columns into ordinary index additions.
 *
 * @param plan - Plan whose blocked changes may include unique indexes on existing columns.
 * @param desired - Snapshot that defines each index being added.
 * @returns Plan with those indexes as safe additions; other blocked changes remain.
 */
function promoteUniqueIndexes(plan: SchemaMigrationPlan, desired: SchemaSnapshot): SchemaMigrationPlan {
	const promoted: SafeSchemaChange[] = [];
	const blockedChanges = plan.blockedChanges.filter(change => {
		if (change.operation !== 'add_index_to_existing_columns') return true;
		const index = desired.tables.find(table => table.name === change.tableName)?.indexes.find(candidate => candidate.name === change.objectName);
		if (!index?.unique) return true;
		promoted.push({ kind: 'add_index', tableName: change.tableName, index, description: `Add unique index ${index.name} on ${change.tableName}.` });
		return false;
	});
	return { ...plan, safeChanges: [...plan.safeChanges, ...promoted], blockedChanges };
}
