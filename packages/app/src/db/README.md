# ActiveRecord + FieldType

Each ActiveRecord field owns one logical value from input and validation
through storage and public output.

## Define an inferred model

Prefer `ActiveRecord.define()` for new models. Declare fields once and infer model properties
and constructor/`create()` inputs. Extend the returned class with ordinary
instance and static methods. The [user example](examples/DefinedUser.ts) is a
complete model with an inferred email property and a domain method.

```ts
import { ActiveRecord } from '@db3.ai/app/db';

class User extends ActiveRecord.define({
	table: 'users',
	fields: field => ({
		id: field.ulid({ primary: true }),
		email: field.email({ required: true }),
	}),
}) {}

const user = User.create({ email: ' USER@EXAMPLE.COM ' });
// user.email is string | null, with the value 'user@example.com'.
// create() returns immediately; the row is not saved yet.
await user.save();
```

Configure the active application and table before saving, as described below.
`define()` itself performs no database work and does not generate migrations.

`class Admin extends User { ... }` retains inferred fields. `User.define({
fields: field => ({ ... }) })` adds another layer, including all inherited
fields. The normal `create()`, query, lookup, hydration and `useDb()` statics
retain their actual receiver type, including methods added by later subclasses.

A matching field name replaces the entire inherited definition, so repeat any
configuration you still need. TypeScript requires overrides to preserve the
application and input value types, protecting methods inherited from the base.
Fields cannot replace existing non-field public instance members. Other settings
inherit unless supplied, including table, primary key, request guards and soft
deletes. Define a new root model if a field needs a different value type.

Factories accept field instances, classes and `{ type, config }` definitions.
Models resolve metadata once. Each record binds separate field state and
copies cloneable literal defaults. Use factories for other defaults.

Properties use application value types. Inputs use the field's `TInput`.
`required: true` validates at runtime and keeps `null` in the property type.
Supply plaintext through the constructor, `create()` or `assign()`.
Password properties return `null` and stay out of public output. Verify using
the bound `PasswordField`. JSON generics describe nested types.

`ActiveRecord.InferInput<typeof User>`, `InferValue`, `InferDbRow` and
`InferDisplay` use the composed field map, also available as `typeof User.fields`.
Typed constructors and `create()` accept optional known fields. Request filling
applies the model's runtime allowlist.

Existing `class User extends ActiveRecord` declarations remain supported, and
can be extended with `define()`. Their static `fields()` overrides keep their
existing behavior: use `...super.fields(field)` to include parent definitions.
Dynamic field maps retain runtime behavior but cannot infer names unknown to
TypeScript. The typed instance `getField()` API is not part of this change;
`getBoundField(name)` continues to return the existing live field.

## Start With Workspace Notes

The [note model](examples/KnowledgeNote.ts),
[scoped operations](examples/workspaceNotes.ts), and
[transaction example](examples/createNotesTogether.ts) show the normal workflow:
define fields, fill permitted request values, assign trusted ownership, save,
query, update and delete. `Model.create()` returns an unsaved record; call
`save()` to persist it.

The [executable lab](examples/runWorkspaceNotes.ts) creates a disposable database,
asserts workspace scoping, validates input, checks rollback and removes its
database afterwards. Copy all four files into one directory, configure a TCP
MariaDB/MySQL test account with CREATE/DROP DATABASE permission, and run the lab
with `tsx`. The [expected result](examples/outputs/workspace-notes.json) is also
asserted by the service-owned example tests. The db3.ai workspace notes guide
provides the full package-install and environment commands.

The lab uses `Database.install()` only to bootstrap its disposable schema. Real
applications use committed migrations. The workspace argument must already be
authorized by the host application; a fillable list is not authentication.

## Run fields and migration changes

After [Installation](https://db3.ai/docs/installation) and local MariaDB test-account setup, copy the shipped SQL labs into your app:

```sh
mkdir -p examples
cp -R node_modules/@db3.ai/app/src/db/examples/. examples/
npx tsx examples/runFieldNotes.ts
npx tsx examples/runNoteMigrations.ts
```

Use Node.js 24 and a MariaDB account that can create and drop disposable
`db3_app_test_*` databases. `DATABASE_URL` takes precedence over `DB_*` values.
Both labs clean up their database. The migration lab uses a temporary directory.

The field lab checks uppercase codes, normalized tags, nested JSON, owner
scoping and encrypted storage. Expect `BRIEF-1`, `["SEO", "Agency"]` and true
protection flags. Use a runtime validator for nested JSON.
[Fields walkthrough](https://db3.ai/docs/fields)

The migration lab rejects an unsafe required column before source generation
and proves a nullable replacement preserves the existing note.
[Migrations walkthrough](https://db3.ai/docs/migrations)

`databaseCommands` from `@db3.ai/app/db/commands` registers `db:migrate`,
`db:check` and `db:make-migration` through the shared [framework CLI](../cli/README.md).
Each action has its own file under `db/commands/` and uses `app().db.migrations`.
Supply only the model registry with `dbOptions: { migrations: { models } }`.
The database service uses `server/database/migrations/` and
`server/database/schema.snapshot.json` under `app().directory`, supplies the
connection and dialect, and lazily creates the manager. No app-owned
`migrations.ts` configuration file or migration path settings are needed.
Register the command array in `server/cli.config.ts`.

The app directory defaults to the working directory when `new App()` runs.
The starter anchors it with `directory: new URL('../', import.meta.url)` in
`server/app.ts`, so importing the app from elsewhere still uses its own files.
The low-level `DatabaseMigrationManager` retains explicit paths for standalone
tooling and disposable migration labs; app service paths follow the convention.

The exported `migrate()`, `check()` and `makeMigration(options)` functions return
ordinary results for application or authorized UI handlers in an existing app
context. Commands retain the manager's validation, production restrictions and
source-generation rules. The CLI owns startup and shutdown; direct action
callers retain ownership of their app. App migration files and model registries live
under `server/database/`.

Copy the exact website tests to `tests/db/runFieldNotes.test.ts` and `tests/db/runNoteMigrations.test.ts`, then run:

```sh
npx vitest run tests/db/runFieldNotes.test.ts tests/db/runNoteMigrations.test.ts
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --skipLibCheck examples/*.ts
```

Full references: [Fields](https://db3.ai/docs/fields-api), [record/query APIs](https://db3.ai/docs/active-record-api), and [migration contracts](https://db3.ai/docs/migrations-api). [Transactions](https://db3.ai/docs/cookbook-transactions) and [encrypted model values](https://db3.ai/docs/cookbook-secrets) reuse these same models and tests.

## Database Connections

The database environment helper reads `DB_CONNECTION` and `DATABASE_URL` at
initialization. Use `mysql`, `mysql2` or `mariadb` with Knex's `mysql2` client.
The selected dialect handles schema and values. Set `DB_POOL_MIN` and
`DB_POOL_MAX` to set whole-number pool limits, which default to zero and ten.
The maximum must be at least one and the minimum must lie between zero and the maximum.
Use individual variables when you supply credentials as separate values.
Generated migrations and live model-schema inspection require MariaDB.

```env
DB_CONNECTION=mariadb
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=db3_app
DB_USER=root
DB_PASSWORD=
```

Postgres names (`postgres`, `pgsql`, `pg`) are reserved in the dialect resolver,
but require the `pg` dependency and pgvector-specific verification before being
used in production.

## Generated Database Migrations

`DatabaseMigrationManager` turns the app's ActiveRecord models into Knex
migrations. Configure absolute migration and snapshot paths and the app's
ledger table. The CLI, development HTTP actions and releases share this manager.

### Plan and apply migrations

- `db:make-migration` compares current models with the committed snapshot,
	writes one reviewable Knex migration for supported changes, and advances the
	snapshot. Nullable columns, required columns with static defaults, ordinary
	non-unique indexes, and static default changes are generated automatically.
	Required columns without defaults and constraints that depend on existing
	data remain blocked for an explicit data-aware migration.
- `db:migrate` applies committed files under Knex's ledger lock. It publishes
	labels, types, choices, link targets and `labelFields` as `code` rows in
	`db3_tables` for Cloud's Database view. It preserves unrelated Cloud rows
	and omits password, encrypted and vector fields.
- `db:check` compares models, the committed snapshot, migration history,
	and live model-owned columns and keys. Extra tables, extra columns and
	comments are tolerated. Index names and definitions must match.
- `db:sync` runs make, migrate and check in development.

### Generate migrations from models

Run `db:make-migration` to review the diff. Commit the migration and snapshot together.

### Expand and contract

Keep migrations compatible with the previous release so code can roll back
without restoring data. Generated migrations declare `phase = "expand"` for
additions or newly optional columns. Other changes and undeclared files are
`"contract"`. `db:migrate` records phases in `<ledger>_phases`. Installation
requires an exact `check().matches` result. App boot uses `check().compatible`,
which permits recorded expansions from a newer release.

Use two releases to remove columns, tables or indexes.

1. Run `db:make-migration --retire` or `apps:make-migration <id> --retire`.
	Retired columns become optional so new writes can omit them.
2. Generate a later `db:make-migration --drop-retired` release. On existing
	databases, the runner requires the retirement to have been applied earlier.

`allowDestructive` drops immediately as a contract migration.
`db:make-migration --unique-indexes` adds the expand index in one ALTER.
Duplicates stop the migration. Resolve them before retrying.

Generate and review migrations in development under the cross-process lock.
Commit the migration and its snapshot together. The Knex ledger tracks
filenames. Restore any edited, already applied file and add a forward migration.

`db:migrate --baseline-if-matching` adopts an untracked schema that matches
model-owned tables, columns, indexes and foreign keys. It tolerates comment
drift and records a rollback fence. Fresh databases apply the files.
Development sync follows the same policy.

Apply committed migrations before API, worker and scheduler startup.
`Database.install(...)` bootstraps framework tests and disposable databases.

## Tables as files

Tables can be designed as data instead of code: one JSON file per table in
`db3/tables/<name>.json`, checked into the app's repo with the migrations generated
from it. Git is how designs move between a laptop and db3 Cloud: designing a
table in a development environment writes the file, and pulling the repo gives
you the same tables locally.

```json
{
	"version": 1,
	"name": "orders",
	"display": ["number"],
	"fields": [
		{ "name": "number", "type": "text", "required": true },
		{ "name": "customer", "type": "link", "link": { "table": "customers" } },
		{ "name": "status", "type": "choice", "choices": ["open", "paid"] }
	]
}
```

Every table has an implicit ULID `id`. Field types are `text`, `longText`,
`integer`, `number`, `boolean`, `datetime`, `choice` (with `choices`), `email`,
`url`, `json` and `link` (with `link.table`, stored in a foreign-key column named
after the field, `RESTRICT` on delete). Fields take an optional `label`, `help`
and `required`; tables take an optional `label` and `help`. `help` becomes the
table or column comment in the database, which the Cloud Databases view shows. `display` names up to five fields that label a row when another
table links to it. Names are lower case and `db3_` is reserved.

`app.db.tableModels` compiles the files into ActiveRecord models, and the
migration manager adds them to the app's models, so `db:make-migration`,
`db:migrate` and `db:check` treat them like models in code. `app.db.saveTable(definition,
{ expectedRevision })` writes a file through `FileTableDefinitionStore` and
generates its migration; a new table passes `expectedRevision: null`, a change
passes the revision it read, and a stale revision is refused. When the migration
is blocked (a new required field on a table with rows, say) or generation is
refused in production, the file is put back as it was. Files are tab-indented
JSON with a stable key order, so diffs stay small.

## Application Backups

Register and invoke the app's dump policy on the active database.

```ts
app().db.setBackupHandler(request => databaseBackup.create(request));

const manifest = await app().db.backup<DatabaseBackupManifest>({
	backupId,
	createdAt,
	trigger: 'manual',
});
```

The database forwards the request and returns the handler's result or error.
Calling before registration reports a configuration error. The application
owns dump selection, storage, retention, locking and restore verification.

## Field Lifecycle Types

Every `FieldType` uses this generic shape:

```ts
FieldType<TValue, TDbValue = TValue, TDisplayValue = TValue, TInput = TValue>
```

- `TInput`: values `setValue()` can accept. This is the boundary for app code
	and request filling.
- `TValue`: hydrated backend/app value used by model properties.
- `TDbValue`: raw storage value read from or written to the database.
- `TDisplayValue`: value returned for frontend forms, API transport, and JSON.

The standard lifecycle methods are:

- `setValue(input)` converts `TInput` into `TValue`.
- `setFromDb(dbValue)` converts `TDbValue` storage into `TValue`.
- `toDbValue(value)` converts `TValue` into storage.
- `toDisplayValue(value)` converts `TValue` into frontend/API-safe data.

`toJSON()` is a transport alias for display data. Use `toAppData()` when code
wants hydrated backend values.

## Request Filling

Fields do not own request keys. The model/request boundary owns how a specific
payload maps into logical model keys.

```ts
class Website extends ActiveRecord {
	static override requestGuarded = ['user'];

	static readonly onboardingRequestMap = {
		website: 'url',
		business: 'businessName',
		audiencePhrases: 'targetAudiencePhrases',
		competitors: 'competitorWebsites',
	} satisfies ActiveRecordRequestMap;
}

const website = new Website();

website.setFromRequestWithMap(request.body, Website.onboardingRequestMap);
website.assign({ user: currentUser });
```

Use:

- `assign(input)` for trusted app/internal values keyed by model field name.
- `setFromRequest(data)` for request/form values keyed by model field name.
- `setFromRequestWithMap(data, dataToFieldMap)` for endpoint-specific payload
	keys.

Request filling skips primary and generated fields by default. It also respects
model-level `requestFillable` and `requestGuarded` settings. Protected fields
such as ownership links should stay guarded and be set from trusted app code.

## Validation

Use the [request validator](../validation/README.md) before assigning an
untrusted payload.

```ts
import { validate } from '@db3.ai/app/validation';

const result = validate(request.body, Website.validationRules());
```

`validate()` on a record checks assigned and loaded fields. `getErrors()`
reflects the latest validation scope. Select the primary key when you plan
to save a projected record. A selected SQL NULL still participates in
validation. `patch()` checks only the supplied fields before writing.

## Projections

Use `ActiveProjection` for joined or computed SQL rows.

```ts
class ContentPlanItemProjection extends ActiveProjection {
	static override fields(field: ProjectionFieldBuilder) {
		return {
			...field.fromModel(ContentPlanItem),

			keywordSearchVolume: field.from(Keywords, 'searchVolume', {
				alias: 'keyword_search_volume',
				default: 0,
			}),
		};
	}
}
```

`field.from(Model, key)` reuses a field's codec. Set `alias` for a renamed
SQL column. `toAppData()` returns hydrated values. `toDisplayData()` and
`toJSON()` apply display formatting. Keep the join query with its projection.

## App Data

For ordinary model reads, prefer the field-aware ActiveRecord query API:

```ts
const keywords = await Keywords
	.where('website', websiteId)
	.orderBy('searchVolume', 'desc')
	.all();

return keywords.map(keyword => keyword.toDisplayData());
```

Fields map logical names to storage and validate `patch()` assignments.
`select()` bounds each row. Use a stable order for paging. `count()`
aggregates the filtered rows before paging. `count(field)` counts
non-null values.

```ts
const progress = await WebsitePage
	.where('website', websiteId)
	.select('analyzeStatus', 'analyzeData')
	.all();

const keywordCount = await Keywords
	.where('website', websiteId)
	.count();
```

## JSON Fields

Use `field.json<T>()` for permissive JSON storage. It accepts decoded values or
JSON strings, keeps the decoded value in app memory, and serialises the value
when writing to the database.

```ts
metadata: field.json<Record<string, unknown>>({
	column: 'metadata',
})
```

Use `field.encryptedJson<T>()` for JSON-compatible credentials and secrets that
the application must decrypt later. It stores versioned authenticated
ciphertext in a long text column, is always hidden from model JSON, and cannot
be queried directly. Encryption is provided by the active app's central
`app().security` service. Sensitive fields should normally opt out of default
selects and be loaded only by the server workflow that needs them.

```ts
blogIntegration: field.encryptedJson<BlogIntegration>({
	column: 'blog_integration',
	selectedByDefault: false,
})
```

See [../security/README.md](../security/README.md) for key configuration,
payload behavior, and operational requirements.

`field.stringList()` stores a normalized string array. `field.vector({ dimensions })`
stores a finite numeric array as a native vector. MySQL binds float32 bytes.
MariaDB uses `VEC_FromText(...)` and indexes required vectors by default. Use
`indexName` to name an index and `index: false` to skip it. Select vectors with
`Model.query().withField('embedding')` or configure `selectedByDefault: true`.
Assign `null` to clear an optional vector.

Use `whereVectorSimilarTo()` for dialect-aware nearest-neighbour style queries.
The query builder owns the SQL differences between MariaDB and PostgreSQL, while
the caller supplies the logical vector field and query vector.

```ts
const rows = await WebsiteEmbedding
	.query()
	.where('website', websiteId)
	.whereVectorSimilarTo('embedding', queryVector, {
		as: 'distance',
	})
	.limit(10)
	.toKnex();
```

`field.jsonString<T>()` remains available for older model code and text-backed
JSON columns. Prefer `field.json<T>()` for new arbitrary JSON fields when no
more specific field exists.

## Link related records

Use `field.link(() => Author)` with an ID, `EntityRef`, target record or object
with the target's logical key. Display returns the ID. Use `post.author?.load()`
to fetch the target or `with('author')` to batch loads and expand output.

```ts
const posts = await Post.query()
	.where('author', authorizedAuthorId)
	.select('title')
	.with('author')
	.all();
```

An expanded link to a missing or trashed record produces null. Authorize
access to the relation before including its fields in a response.

## Trash and restore records

Set `softDeletes` to the logical marker field, or use `true` for the
conventional `deletedAt` field. Add the nullable timestamp through a
migration and allowlist the request-writable fields.

```ts
class Post extends ActiveRecord.define({
	table: 'posts',
	softDeletes: 'deletedAt',
	requestFillable: ['title'],
	/** Defines the archive marker and the authorized link to an author. */
	fields(field) {
		return {
			id: field.ulid(),
			title: field.string({ required: true }),
			author: field.link(() => Author),
			deletedAt: field.timestamp({
				column: 'deleted_at',
				index: true,
			}),
		};
	},
}) {}
```

Default model queries exclude trashed rows. Use `withTrashed()` to include them,
`onlyTrashed()` to inspect deleted rows, `restore()` to clear `deletedAt`, and
`forceDelete()` for authorized permanent removal. Apply the same application
predicate to reads and bulk writes. Trashing or restoring a record saves its
lifecycle timestamps and leaves the other edits pending.

## Custom Fields

When writing a field, implement only the methods that differ from the base
class:

- `createState()` when the field needs custom state.
- `parse()` or `setValue()` for `TInput` to `TValue`.
- `fromDbValue()` for `TDbValue` to `TValue`.
- `toDbValue()` for `TValue` to `TDbValue`.
- `toDisplayValue()` or `getDisplayValue()` for `TValue` to `TDisplayValue`.
- `collectErrors()` or `validate()` for field-level validation.
- `getValidationRules()` for reusable request validation rules.
- `getDbSchema()` for install/sync/migration metadata.
- `getQueryValue()` when query values need conversion.
- UI helpers such as `defaultFormComponent()`.

Normalize invalid input for field validation. Throw for programming errors or
unrecoverable input.

## Lock a row during a transaction

Use `forUpdate()` inside a transaction to exclude competing writers.

```ts
await app().db.transaction(async () => {
	const user = await User.where('id', userId).forUpdate().firstOrFail();
	// Read and update protected state here, then save the model.
	await user.save();
});
```

Build the query inside the transaction. Locks release on commit or rollback,
including rollback after an exception or lost connection. Auto-commit locks
last one statement. Keep email, network requests and user input outside the
transaction. Ordinary reads can still see committed state. Lock scope and
options depend on the database engine and indexes.

Infrastructure adapters use `ActiveRecord.getScopedDb()` for the explicit
`withDb` connection or `undefined`. Model code uses `getDb()`.

## UTC timestamp contract

`TimestampField` stores Date values in memory and projects ISO UTC strings.
Offset-free ISO and SQL inputs mean UTC. Explicit offsets resolve to UTC
and invalid inputs become null. Resolve named time zones before assignment.

`db()` configures driver conversion and SQL sessions for UTC on all supported
engines. PostgreSQL receives UTC calendar components for timestamp columns.
Configure both conversion and session time zone for custom Knex connections.
Inspect and migrate previously misencoded values during adoption.
