# Your DB3 app
## Getting Started

Use Node.js 24 or newer and a new MariaDB database. Create an independent
project with the published packages. The starter is a private notes app.

```sh
npm exec --yes --package=@db3.ai/create@0.2.0 -- create-db3 my-notes --no-install
cd my-notes
npm install
```

Configure the database in `.env` and follow **Run locally**. When working in
the source repository, run these commands from `apps/starter` instead.

### Create a project from a local release

Maintainers can test unpublished builds from local archives. Replace the
paths below with the actual filenames from the build.

```sh
npm exec --yes --package=/path/to/db3.ai-create-0.1.0.tgz -- create-db3 my-notes --no-install
cd my-notes
npm install /path/to/db3.ai-pure-0.1.0.tgz /path/to/db3.ai-app-0.1.0.tgz
```

Configure a disposable development database and follow Run locally below.
[Build the package candidates](../../packages/create/README.md#test-the-unpublished-preview)

### Run locally

Use Node.js 24+, npm and MariaDB. Docker and `OPENAI_API_KEY` are optional.

The creator installs, migrates and starts the app after `.env` setup.
With `--no-install`, set up MariaDB and run the commands below.

```sh
npm install
npm run db:migrate
npm run dev
```

Open the app, register with a password of at least 12 characters and save a
note. Your account can read, delete and summarise its own notes. [Open Notes](http://localhost:5173)

### Where to build

The starter and generated apps use `client/` for the browser and `server/`
for the backend.

```text
client/main.ts                   Browser entry point
client/App.vue                   Landing, login and the protected notebook
client/api.ts                    Browser calls to the server API
client/style.css                 Application styles
server/config.ts                 Server configuration; public values are explicit
server/app.ts                    Framework services and password/Google provider config
server/cli.config.ts             Service command registration for the framework CLI
server/models/Note.ts            Field definitions, validation and storage
server/http/createServer.ts      Auth, note ownership and HTTP routes
server/ai/summariseNote.ts        Application-owned prompt and authorization
server/database/models.ts        Complete model registry for migrations
server/database/migrations/      Committed migrations
server/database/schema.snapshot.json    Model schema baseline
tests/app.test.ts                Real Auth/SQL tests; simulated external AI
```

`server/cli.config.ts` supplies the app factory, database commands and
`prepareApp` for installed apps and schedules. List commands offline with
`npx db3 --help` or `npx db3 list --json`.
`npx db3 repl` boots the app and exposes `app()`, `Note` and `models.Note`.

```js
await Note.query().limit(5).all()
await app().db.migrations.status()
```

Use `.exit` or Ctrl+D to quit. The JavaScript REPL supports top-level `await`.
`dbOptions: { migrations: { models } }` configures `app().db.migrations`.
Migration paths resolve relative to the app directory in `server/app.ts`.

Add a nullable subtitle in the `fields` factory of `server/models/Note.ts`.

```ts
subtitle: field.string({ required: false, maxLength: 160 }),
```

For browser edits, add the field to `requestFillable`, the HTTP body schema
and the form. Generate, review and apply the migration.

```sh
npm run db:make:migration -- add_note_field
# Review the generated migration and snapshot before applying.
npm run db:migrate
npm run db:check
```

Apply the migration before reloading. Generation runs `npm run check`.
Review backfills and existing records, commit the migration and snapshot
together, and create a new migration for later changes.

Extend `ActiveRecord.define({ table, fields })` to infer field and input
types. Place methods in the class body and `requestFillable` in the
definition. Required fields can be null before validation. Persist the
record returned by `Model.create()` with `save()`. [ActiveRecord guide](https://db3.ai/framework/docs/active-record)

### Test your app

```sh
npm run check
npm run build
npm test
```

Tests use real MariaDB and remove their `db3_app_test_*` databases afterwards.
Set `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER` and `TEST_DB_PASSWORD`
in `.env` for a dedicated test account.

```sql
CREATE USER 'db3_test'@'127.0.0.1' IDENTIFIED BY 'replace-with-your-test-password';
GRANT ALL PRIVILEGES ON `db3\_app\_test\_%`.* TO 'db3_test'@'127.0.0.1';
```

Provision that account as a database administrator or use a disposable server.
Missing test infrastructure fails the run. Tests and hooks have 30 seconds.
AI tests use a dummy key and simulated responses.

### Read application configuration

Set `DB3_NOTES_ATTACHMENT_MAX_BYTES` at startup to cap uploads, page captures and
illustrations. The default is 1 MiB and the maximum is 64 MiB.
[Shared configuration contract](../../contracts/README.md#read-application-configuration)

### Install a feature app

Social owns its models, routes, migrations and browser component under
`apps/social/`. The host discovers it by `manifest.json` and `App.ts`.

Configure the database, run `npm run db:migrate` and `npm run dev`, then create
the administrator account while online app management is disabled. Verify
the email independently. In `npm run repl`, load the account with
`UserIdentity.where('email', 'admin@example.com').firstOrFail()`, call
`markEmailVerified()` and `save()` only after verification, and record its `id`.
Set `APP_ADMIN_USER_ID` to that ID, `APP_ADMIN_EMAIL` to the same address, and
`APPS_MANAGE_ONLINE=true`. Restart to reserve that address from public
registration. Sign in again and choose **Apps → Install**. Save a Social
opportunity and watch its private badge update. The host refreshes on focus,
after a save or status change, and on **Refresh navigation**.

Use a verified administrator session under 15 minutes old in the single
web process. With workers or replicas, keep online management disabled,
stop the consumers and use the CLI.

```sh
npm run db3 -- apps:list
npm run db3 -- apps:install social
npm run db3 -- apps:disable social
npm run db3 -- apps:enable social
npm run db3 -- apps:uninstall social
```

`npm run check` generates the optional `app().social` service type in
`.db3/apps.d.ts`. Social owns prefixed tables, its snapshot and migration
ledger. Run `npm run db3 -- apps:make-migration social change_name`, review
and commit the changes, bump the manifest and package version, then install
during maintenance. Write and test a reversal before installing. After
disable, `apps:rollback social` runs the latest authored `down()` once.
Uninstall retains data.

### Install a packaged feature app

Stop consumers, then pack and add the private Social example from the host root.

```sh
feature_archive_dir=$(mktemp -d)
npm pack ./apps/social --pack-destination "$feature_archive_dir"
mv apps/social "$feature_archive_dir/social-source"
npm install "$feature_archive_dir/db3.ai-social-0.1.0.tgz"
npm run db3 -- apps:install social
```

Export the package.json with `db3.app: true` and include the root manifest.
Move the local source out of discovery before installing the package.
Run SQL changes through the db3 CLI during maintenance.

Uninstall the feature before removing its folder or running
`npm uninstall @db3.ai/social`. Rebuild the browser bundle and restart after
code changes. Reinstall a compatible copy to recover retained records.
The Apps UI lives in `client/AppWorkspace.vue`. The framework's
`scripts/tests/framework-app-consumer.test.mjs` checks package lifecycle.
[Shared package lifecycle](../../contracts/README.md#install-a-packaged-feature-app)

### Open a packaged feature in the browser

Sign in and open **Apps**, then select Social. The host reads its
viewer-specific navigation and lazily loads the Vue component. Set
`db3.client` in the package metadata to point to its exported browser entry.
The Vite plugin includes the package in browser discovery and Tailwind scanning.
[Shared browser package contract](../../contracts/README.md#open-a-packaged-feature-in-the-browser)

### Show app navigation for the current viewer

Set `navigation(context)` on an app. Notes calls it with the signed-in
actor and the authorized workspace, when selected.
[Shared viewer navigation](../../contracts/README.md#show-app-navigation-for-the-current-viewer)

### Inspect the app catalogue

Use `application.apps.describe()` or `npm run db3 -- apps:list --json`.
Notes serves the same descriptions at `GET /api/apps`.
[Shared catalogue contract](../../contracts/README.md#inspect-the-app-catalogue)

### Run app lifecycle hooks

Declare `afterInstall(app)` for retry-safe data setup after migration validation.
Use `beforeUninstall(app)` to check whether the feature can withdraw. A failed
setup keeps the feature unavailable until installation is retried. A refusal
from the uninstall hook preserves the installation.

Use `start({ app, service, defer })` for resources such as listeners or worker
adapters. Register cleanup with `defer` immediately after acquiring each
resource. Dependencies start first. Drain app work before shutdown. Cleanup
runs in reverse order, including after failed startup.
[TypeScript app reference](../../packages/app/src/apps/README.md#lifecycle-and-administration) · [Shared lifecycle contract](../../contracts/README.md#run-app-lifecycle-hooks)

### Manage a feature app online

Enable `APPS_MANAGE_ONLINE=true` with the verified administrator configured
above. A same-origin session under 15 minutes old can call
`POST /api/app-management/workspace_notes/disable`. Use `enable`,
`uninstall` or `install` at the same endpoint.

Custom hosts call `application.apps.manage(action, id)` after authorization
and use `application.apps.run(operation)` for admitted work. Stop all roles
for offline maintenance.
[TypeScript app reference](../../packages/app/src/apps/README.md#lifecycle-and-administration) · [Shared management contract](../../contracts/README.md#manage-a-feature-app-online)

## Handle Requests

Vite proxies `/api` from 5173 to Fastify on 3001. Match `PORT` and
`APP_ORIGIN` to `vite.config.ts`.

### Memoize request lookups

In a Notes handler, share a read for the already authorized owner.

```ts
const labels = await application.requestContext.remember('notes:labels', loadLabels);
```

Concurrent callers share one lookup. Failed loads can retry. Key by owner and query inputs.
[Request context API](../../packages/app/src/server/README.md#request-context) ·
[Shared contract](../../contracts/README.md#memoize-request-lookups)

### Drain and cancel HTTP work

Cancel request I/O when `reply.raw` closes before `writableFinished`.
Install `registerHttpDrain(server)` before listening and keep its callback
registered with `process.on`.
[Shared contract](../../contracts/README.md#drain-and-cancel-http-work)

### Bound request bodies

Check write origins in `onRequest`. Set `bodyLimit` for buffered JSON. Notes
uses 96 KiB for ordinary JSON and 8,192 bytes for imports.
[Shared contract](../../contracts/README.md#bound-request-bodies)

### Build application links

Set `APP_ORIGIN`. The Notes recovery worker uses
`application.url.to('/auth/recovery.html#reset')`.
[TypeScript URL service](../../packages/app/src/url/README.md) ·
[Shared URL contract](../../contracts/README.md#build-application-links)

### Import a linked note

As the owner, post `url` and `title` to `/api/notes/import` on the Notes origin.
Notes allows 20,000 UTF-8 bytes and five seconds for the source.
`DB3_NOTES_IMPORT_ORIGIN` pins both the source and redirects.
[TypeScript network service](../../packages/app/src/network/README.md) ·
[Shared Notes import contract](../../contracts/README.md#import-a-linked-note)

### Guard browser traffic

Run `npm run --silent notes:browser-proxy` for an owned Chromium context.
[Browser transport contract](../../contracts/README.md#guard-browser-traffic)

#### Capture a rendered page into a note

Set the capture worker credentials and call the owned capture route.
[Page capture contract](../../contracts/README.md#capture-a-rendered-page-into-a-note)

### Validate request data

Check parsed request data before saving. Notes uses `Note.validationRules()`
and checks the raw body before Fastify can coerce its fields.

```ts
import { validate } from '@db3.ai/app/validation';

const result = validate(body, { title: ['required', 'string', 'maxLength:120'] });
```

Use the authenticated session and writable model fields when saving.
[TypeScript validation reference](../../packages/app/src/validation/README.md) ·
[Shared request contract](../../contracts/README.md#validate-request-data)

### Describe an app API

Use Zod `input` and scoped `upload.library` and `download.library` resolvers.
Set upload `types`, `maxBytes` and `folderPath`. Render with `appOpenApi` and `appReference`.
[Shared API contract](../../contracts/README.md#describe-an-app-api)

### Handle HTTP failures

Enable `DB3_NOTES_HTTP_ERROR_BOUNDARY=1`. Find 5xx ULIDs in server logs.
Install `registerHttpErrorHandler(server)` before routes. Use `mapError` for
client errors and `onServerError` for private logs. Buffered input uses
`request_failed` for size and `bad_request` for invalid JSON.
[TypeScript server reference](../../packages/app/src/server/README.md#http-errors) ·
[Shared HTTP failure contract](../../contracts/README.md#handle-http-failures)

### Read JSON in the browser

Open `/api/config` to see indented JSON. Enable the hook with
`registerBrowserJsonFormatting(server)` before routes.
[Shared JSON negotiation contract](../../contracts/README.md#read-json-in-the-browser)

### Render a private note

Sign in, save a note and open `/notes/<id>/view` on the app origin. The server
renders the title and body for the owner. Guest and foreign requests get 401
and 404 respectively. Pages are private and uncached.

Load viewer-scoped data and set status and plain-text title in
`createSsrRenderContext`. Escape user text and assemble the document with
`renderSsrDocument`. Use head and app markers for read-only pages. In development,
Vite proxies to Fastify.
[TypeScript Notes route](server/http/registerNotePage.ts) ·
[Shared server rendering contract](../../contracts/README.md#render-a-private-note)

### Render a public guide

**Ask the Notes assistant** under `/guide` uses `APP_ORIGIN` for its canonical URL.
Unknown pages return an uncached 404 with `noindex, nofollow`.

Mount explicit public routes with `fastifySsr`. Set title, meta, canonical
link and JSON-LD on `context.head`. Return body, status and cache headers.
[TypeScript Notes guide route](server/http/registerNotesGuide.ts) ·
[Shared public guide contract](../../contracts/README.md#render-a-public-guide)

### Load assets from a build manifest

The guide serves immutable stylesheets with content hashes.

Track rendered modules in `context.modules` and apply `applyViteSsrManifest`
to that request's head. `npm run build:notes-guide` rebuilds the guide bundle.
Use `preloadJavaScript: false` for a page without hydration.
[Vite adapter reference](../../packages/app/src/ssr/README.md#vite-and-fastify-integration) ·
[Shared asset manifest contract](../../contracts/README.md#load-assets-from-a-build-manifest)

### Develop with live browser assets

After migration, run `npm run dev` and open `APP_ORIGIN`. Vite watches `client/`.
`tsx watch` restarts Fastify. In Studio, set its `PORT` and `DB3_ENVIRONMENT_MODE=development`.

Register `fastifyViteSsr` with page routes and the server entry.
[Vite adapter reference](../../packages/app/src/ssr/README.md#vite-and-fastify-integration) ·
[Shared development contract](../../contracts/README.md#develop-with-live-browser-assets)

## Handle Data

### Configure a database connection

Web and workers use `DATABASE_URL` or `DB_*` settings. Set
`DB_CONNECTION=mariadb` for Notes and its migrations.
Set `DB_POOL_MAX` to cap open connections per process. It defaults to ten.
Each database session uses UTC.
[Connection contract](../../contracts/README.md#configure-a-database-connection)

### Store a native vector

Use `field.vector({ dimensions: 3, required: true, indexName: 'notes_embedding_cosine' })`.
Load with `.withField('embedding')`. Set `index: false` to skip the index.
[Vector contract](../../contracts/README.md#store-a-native-vector)

### Design tables from files

Store version-one JSON in `db3/tables`. Generate, review and commit the schema
change before applying it. Adding a required field to an existing table needs
a data migration. Apply a label-only edit by running the migration command again.

```sh
npm run db3 -- db:make-migration review_tables
npm run db3 -- db:migrate
```
[Table design contract](../../contracts/README.md#design-tables-from-files)

### Store flags and counts

Use `field.boolean({ default: false })` and `field.integer({ min: 0 })`.
[Field contract](../../contracts/README.md#store-flags-and-counts)

### Store decimal values

Use `field.decimal({ precision: 4, scale: 3 })`.
[Decimal contract](../../contracts/README.md#store-decimal-values)

### Generate numeric primary keys

`field.bigIncrements()` fills the key on save.
[Generated key contract](../../contracts/README.md#generate-numeric-primary-keys)

### Declare choice fields

Use `field.choice({ choices: ['Pending', 'Approved'], default: 'Pending' })`.
[Choice contract](../../contracts/README.md#declare-choice-fields)

### Store UUID text

Use `field.charUuid({ primary: true, default: randomUUID })` with `node:crypto`.
[UUID contract](../../contracts/README.md#store-uuid-text)

### Store structured JSON

Use `field.json()`, `field.jsonText()` or `field.jsonLongText()`.
Query objects or quoted strings with `where()`.
[JSON contract](../../contracts/README.md#store-structured-json)

### Normalize string lists

Use `field.stringList({ maxItems: 8, truncate: false })`.
[List contract](../../contracts/README.md#normalize-string-lists)

### Store review URLs

Use `field.url({ column: 'target_url', required: true })`.
[URL contract](../../contracts/README.md#store-review-urls)

### Store titles and long text

`field.string({ length: 24, maxLength: 8 })` and `field.text()`.
[Text contract](../../contracts/README.md#store-titles-and-long-text)

### Store review contact emails

`field.email({ required: true })`.
[Email contract](../../contracts/README.md#store-review-contact-emails)

### Generate ULID model keys

`field.ulid()` generates on creation. Use `field.ulid({ generated: 'db' })`
with a SQL default or trigger and `DB_CONNECTION=mariadb`.
[ULID contract](../../contracts/README.md#generate-ulid-model-keys)

### Store UTC timestamps

Notes uses `field.timestamp({ precision: 3, auto: 'both' })` for `updatedAt`.
[Timestamp contract](../../contracts/README.md#store-utc-timestamps)

### Describe tables in Cloud

Set `labelFields: ['title']` and `label: 'Title'`. Run `npm run db:migrate`.
[Field settings](../../contracts/README.md#describe-tables-in-cloud)

### Link related records

Use `field.link(() => Reviewer, { column: 'reviewer_ref', onDelete: 'SET NULL', onUpdate: 'CASCADE' })`.
Assign `{ reviewerKey: id }` using the target's logical key. Call `.load(db)`
for one reference or `.with('reviewer')` for nested results.
[Shared link contract](../../contracts/README.md#link-related-records)

### Generate migrations from models

Commit reviewed `server/database` changes.

```sh
npm run db3 -- db:make-migration add_review_fields
npm run db3 -- db:migrate
npm run db3 -- db:check
```

[Migration workflow](../../contracts/README.md#generate-migrations-from-models)

Run `apps:make-migration review_labels NAME` and `apps:install review_labels`.
Commit the feature's `database/` changes.

### Inspect live database schema

Run `npm run db3 -- db:schema-inspect server/database/schema.snapshot.json`.
Drift returns a JSON report and exits 1.
[Schema inspection contract](../../contracts/README.md#inspect-live-database-schema)

### Adopt an existing schema

Run `npm run db3 -- db:migrate --baseline-if-matching` and check the `baselined` receipt.
[Adoption contract](../../contracts/README.md#adopt-an-existing-schema)

### Monitor database queries

Set `PLATFORM_QUERY_MONITOR=slow` to emit `db.query`. Use
`PLATFORM_QUERY_MONITOR_SLOW_MS` and `PLATFORM_DEVTOOLS_EVENTS_URL` for the
threshold and sink. `PLATFORM_QUERY_MONITOR_BINDINGS=false` omits values.
[Query monitor](../../contracts/README.md#monitor-database-queries)

### Project joined rows

`/api/notes/:id/overview` uses owner-scoped `ActiveProjection.fromDb`
with `field.from` or `field.fromModel`.
[Projection](../../contracts/README.md#project-joined-rows)

### Page and filter records

`GET /api/notes?from=2026-11-09&before=2026-11-11&limit=20&offset=20` uses
`where('createdAt', '>=', from)` and `count()` for filtered totals.
[Query contract](../../contracts/README.md#page-and-filter-records)

### Patch matching records

```ts
await Note.query().where({ owner, id, title: expected }).patch({ title: result });
```

[Bulk update contract](../../contracts/README.md#patch-matching-records)

### Validate record updates

Call `await note.validate()`. Include `id` when selecting fields for a save.
[Update validation contract](../../contracts/README.md#validate-record-updates)

### Explore the app in the console

Run `npm run db3 -- repl`, then `await Note.query().limit(5).all()`.
[Console contract](../../contracts/README.md#explore-the-app-in-the-console)

### Select a cache store

Set `DB3_NOTES_CACHE_STORE=memory`. The trimmed `config.cache.default` selects
the store from `config.cache.stores` for `app().cache`.
[Cache settings](../../contracts/README.md#select-a-cache-store)

### Share memory cache values

Set `clone: false` on the named memory store to share values returned by
`get` and `getOrSet` in one process. In Notes, set `DB3_NOTES_CACHE_CLONE=false`.
[Ownership contract](../../contracts/README.md#share-memory-cache-values)

### Derive cache lifetimes from values

Pass `ttl: ({ count }) => count === 0 ? 5_000 : 30_000` and
`refreshThreshold: ({ count }) => count === 0 ? 0 : 2_000` to `getOrSet`.
Durations are milliseconds. The TTL uses the loaded count. The threshold
uses the cached count.
[Notes count](server/models/noteStats.ts) · [Cache policy contract](../../contracts/README.md#derive-cache-lifetimes-from-values)

### Invalidate a cache key

`await app().cache.forget(key)` acknowledges an absent key too. A load
already running can refill it. A Redis write failure follows the configured
policy. Use the Notes console to invalidate a shared count key.
[Invalidation contract](../../contracts/README.md#invalidate-a-cache-key)

### Use portable cache keys

Keys trim ECMAScript whitespace at both ends, including U+FEFF. U+0085
is significant. Blank keys fail and long keys keep their full spelling.
[Key contract](../../contracts/README.md#use-portable-cache-keys)

### Use a shared Redis cache

Set `DB3_NOTES_CACHE_STORE=shared`, `DB3_NOTES_CACHE_URL` and
`DB3_NOTES_CACHE_NAMESPACE` on each replica. Create and delete invalidate `/api/notes/stats`.
`DB3_NOTES_CACHE_FAILURE=bypass` uses MariaDB fallback. `strict` surfaces failures.
[Cache guide](../../packages/app/src/cache/README.md) · [Redis contract](../../contracts/README.md#shared-redis-cache)

### Attach private files

Migrate, sign in and create a note. Upload binary data with `X-Filename`.
Upload and delete from the same origin. Delete files before the note.
Local storage uses `storage/app` or `DB3_NOTES_FILES`.
[Notes attachment contract](../../contracts/README.md#notes-private-attachments) ·
[Route source](server/http/noteAttachments.ts)

### Use S3-compatible storage

Select an `archives` S3 disk from `DB3_STORAGE_DISKS`. In the Notes console,
`await app().storage.disk('archives').delete('exports/old.json')` reports
presence at HEAD after DELETE succeeds, even for a missing key. A refusal throws.
[S3 storage contract](../../contracts/README.md#s3-compatible-storage) · [S3 deletion contract](../../contracts/README.md#report-whether-an-s3-object-was-deleted)

### Browse private media folders

Use `app.media.rootFor`, `ensureFolder`, `attachFile` and `items` with the
authorized library. Notes exposes placements and the tree alongside its
existing attachment routes. [Media folder contract](../../contracts/README.md#browse-private-media-folders)

### Share media paths with file versions

Use `app.media.storeItemVersion` with an authorized library and an absolute
media path. It keeps the placed item's ID and adds a revision. Use `versions`
to list revisions and `deleteVersionedItem` to release the path.
[Shared path contract](../../contracts/README.md#share-media-paths-with-file-versions)

### Write a revision by stable item ID

Post `{"content":"# Revised brief"}` to the workspace file's `/versions` route.
In app code, authorize the item and call `app.media.storeVersion({ item: itemId, stream })`.
It inherits the filename, MIME type and source unless the caller supplies them.
[Shared revision contract](../../contracts/README.md#write-a-revision-by-stable-item-id)

### Choose a disk for Notes attachments

Set `DB3_NOTES_DISK` from `DB3_STORAGE_DISKS`. Cloud configures buckets.
Mount the original disk for downloads and deletes.
[Disk contract](../../contracts/README.md#notes-attachment-disks)

### Write public and private media

Write a new file to an authorized library with a named disk and optional
visibility. Omitted visibility defaults to private.

```ts
const file = await app.media.storeFileStream({
	library, disk: 'uploads', name: 'scan.png', mimeType: 'image/png',
	stream, visibility: 'public',
});
```

Notes accepts a canonical raster at `POST /api/notes/:id/public-images` from
the note owner. Follow its `Location` header to read the image without a
session. Delete it through the owner's normal attachment route. File
permissions or bucket ACLs apply at write time. The Notes read route checks
the saved visibility and note association before serving the raster.
[Shared visibility contract](../../contracts/README.md#write-public-and-private-media)

### Choose managed upload types

Import `IMAGE_UPLOAD_TYPES`, `DOCUMENT_UPLOAD_TYPES` and `mediaUploadAccept`
from `@db3.ai/app/media/upload-types`. Pass the selected kinds to the upload
route and use its documented `x-db3-upload` extensions and byte limit in the
chooser.

In Notes, sign in and open **Workspaces**. Choose a workspace with Workspace
Notes enabled, then choose and upload a file under **Workspace files**.
Open the receipt link to download the private file.
[Shared upload contract](../../contracts/README.md#choose-managed-upload-types)

Routes can opt into `VIDEO_UPLOAD_TYPES` for MP4, QuickTime and WebM.
Use `uploadFile` from `@db3.ai/app/media/upload-client` to upload in parts.
Each request checks the signed-in account and workspace. A repeated
final part returns the saved file receipt.

### Stream directly to a workspace disk

Declare an `upload.accept` callback when the app owns the destination.
It checks the caller's disk and path before receiving bytes. The route's
`handle` reads the bounded stream from `body` through EOF and returns
the receipt. Use `types: 'any'` for arbitrary files or declare allowed
kinds and override their limits with `maxBytesByType`.

In Notes, the workspace's `/storage/file` action writes the chosen disk
and path. Omitting the path uses the file name. The `/storage/import`
action takes text up to 64 KiB and PDF up to 128 KiB. Both actions send
the whole file to the same writer after the final part. A committed receipt
can be replayed. If a process fails before saving the receipt, the writer can
run again. Notes publishes by replacing the file at the authorized path.
[Shared disk upload contract](../../contracts/README.md#stream-directly-to-a-workspace-disk)

### Discover storage disks

Run `app().storage.diskNames()` in the Notes console. It includes configured,
host-provided and registered names. `app().storage.defaultDiskName` reports
the default for new writes. [Disk inventory contract](../../contracts/README.md#discover-storage-disks)

### Register a custom storage provider

Add a factory to `storage.drivers` or call `storage.registerDriver(name, factory)`.
For Notes, declare an archive with `driver: "notes-archive"` and `archiveRoot`.
[Provider contract](../../contracts/README.md#register-a-custom-storage-provider)

### List stored files

```js
await app().storage.disk('archives').list('exports', { deep: true }).toArray();
```

Local listings omit size. S3 supplies sizes and available times.
[Listing contract](../../contracts/README.md#list-stored-files)

### Inspect and publish local files

Stage `exports/draft.json` on an `archives` disk in `DB3_STORAGE_DISKS`.

```js
import { readStorageBytes } from '@db3.ai/app/storage';
const archive = app().storage.disk('archives');
const draft = await readStorageBytes(archive, 'exports/draft.json', 64_000);
await archive.copy('exports/draft.json', 'exports/mirror.json');
await archive.move('exports/draft.json', 'exports/current.json');
```

Copies and moves preserve the source's Unix permissions when replacing a file.
[Read contract](../../contracts/README.md#read-stored-bytes-and-text) ·
[Local disk contract](../../contracts/README.md#inspect-and-publish-local-files)

### Use portable storage paths

Both `exports/./note.json` and `exports/note.json` open the same file.
Local and S3 operations check each segment before using the resolved key.
[Shared key contract](../../contracts/README.md#use-portable-storage-paths)

### Back up an application database

Provide `mariadb-dump`, a private `DB3_NOTES_BACKUP_DIR` and client options
in `DB3_NOTES_BACKUP_CLIENT_FILE`.

```sh
npm run db3 -- queue:dispatch demo.database-backup \\
	'{"backupId":"01KD2SGVR00000000000000001","createdAt":"2026-12-12T09:30:00.000Z","trigger":"manual"}' \\
	--queue=notes-backups
npm run db3 -- queue:work --once --queue=notes-backups
```

[Backup contract](../../contracts/README.md#back-up-an-application-database)

### Serialize durable work

Registration trims whitespace. Saved names match exactly. Up to eight
distinct records load at once and repeats share one record. Notes checks
ownership before rendering.
Ordinary numbers use binary64 precision. Keep exact larger integers as
decimal strings. Numeric record IDs must be safe integers.
Numeric overflow and excessive nesting fail at the affected field.

```ts
const envelope = application.serializer.serialize(request);
const restored = await application.serializer.deserialize(payload);
```

[TypeScript API](../../packages/app/src/serialization/README.md) · [Serializer contract](../../contracts/README.md#serialize-durable-work)

### Upload larger Notes attachments

Set the [startup limit](#read-application-configuration). Notes adopts the
upload after disk acknowledgement.
[Notes attachment contract](../../contracts/README.md#notes-attachment-disks) ·
[Shared multipart contract](../../contracts/README.md#write-a-multipart-s3-object)

### Preview private images

Open an owned file's `/image?w=640`. Set `media.images.cacheDisk` and call
`app.media.renderImage(file, { width: 640 })`.
[Image contract](../../contracts/README.md#preview-private-images)

### Reconstruct uploaded images

Post to `/api/notes/:id/attachments/image` to place a reconstructed image in
the note's private tree. In app code, pass the authorized library, stream and
MIME type to `app.media.storeReconstructedVisibleImageStream`. Its optional
`disk`, `folderPath`, `itemName` and `itemMeta` select storage and placement.
[Reconstruction contract](../../contracts/README.md#reconstruct-uploaded-images)

### Read spreadsheet pages

Authorize the managed file in your application before passing it to
`app.media.readRows`. Rows start at 1. Use `more` to request another
page, or set `count` to zero to check whether a row exists at or after
`from`.

```ts
const page = await app.media.readRows(file, { sheet: 'Sales', from: 2999, count: 3 })
```

[Spreadsheet pages](../../contracts/README.md#read-spreadsheet-pages)

### MariaDB on your machine

On macOS, use Homebrew.

```sh
brew install mariadb
brew services start mariadb
mariadb
```

Create a dedicated database and TCP account as an administrator.
[MariaDB setup on other platforms](https://mariadb.com/docs/server/server-management/install-and-upgrade-mariadb)

```sql
CREATE DATABASE `db3-starter` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'db3_starter'@'127.0.0.1' IDENTIFIED BY 'replace-with-your-local-password';
GRANT ALL PRIVILEGES ON `db3-starter`.* TO 'db3_starter'@'127.0.0.1';
```

Set `.env` from `.env.example` in `apps/starter` or the generated app root.
Use the SQL account password.

```dotenv
DB_CONNECTION=mariadb
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=db3-starter
DB_USER=db3_starter
DB_PASSWORD=replace-with-your-local-password
```

Keep `.env` out of Git. Clear `DATABASE_URL` to use individual settings.
Run from the app directory.

```sh
npm run db:migrate
npm run db:check
npm run dev
```

`db:check` should report `matches: true` with zero pending migrations.
Restart after `.env` edits. For connection errors, check the port, database
name and TCP login.

### Optional Docker database

The creator's `--docker` option generates a random database password and starts
MariaDB 11.8 with Docker Compose. The Notes schema uses native vector storage
for similarity search. The Node app runs locally and can also use a MariaDB
server with native VECTOR support.

Install Docker with Compose support. The creator also recognises the standalone
`docker-compose` command used by some Homebrew setups; use that spelling in the
commands below if your installation does not expose `docker compose`.
The engine must run locally: a remote Docker context publishes the database port
on the remote host, not on this computer. The creator refuses remote endpoints.

To use Docker after generating with `--no-install`, set `DB_PORT=33067` and a
non-empty `DB_PASSWORD` in `.env`, then run:

```sh
docker compose up -d --wait db
npm install
npm run db:migrate
npm run dev
```

`docker compose stop` stops the database while retaining its volume. Do not use
`docker compose down -v` unless you intend to delete its data. Changing a password
in `.env` does not reset credentials in an existing database volume.

The bundled image now uses the 11.8 release series. Existing 11.4 databases need
a backed-up, verified upgrade before reusing their data volume with the new image;
changing this template does not upgrade an existing installation automatically.

## Realtime

### Publish a committed application event

Register on `application.events` at startup and unsubscribe on shutdown.
Notes emits `NoteCreated` after commit. The listener delivers an invalidation.

```ts
const removeListener = application.events.listen(NoteCreated, event =>
	publishNoteChange(application, event.ownerId, event.noteId, 'created'),
);
await application.events.dispatch(new NoteCreated(ownerId, noteId));
removeListener();
```

[Event contract](../../contracts/README.md#application-events)

### Watch Notes changes

Sign in and subscribe on `/ws/notes` to `notes:{ownerId}` or `note:{noteId}`.
Reload the HTTP state on `changed` or resubscription. See `server/http/noteRealtime.ts`.
[Socket protocol](../../contracts/README.md#notes-realtime) · [Framework guide](https://db3.ai/framework/docs/websocket)

### Connect a browser client

Import `WebSocketClient` from `@db3.ai/app/websocket/client` and use
`auth: 'cookie'` with the Notes session. The rooms page loads the
compiled module from `/notes/websocket-client.mjs`.
[Shared browser client contract](../../contracts/README.md#connect-a-browser-client)

### Bound WebSocket resources

```sh
DB3_NOTES_WEBSOCKET_LIMITS='{"maxConnections":8,"maxPendingMessages":4,"maxBufferedBytes":8192,"shutdownTimeoutMs":500}'
```

Set this on the Notes web process. In TypeScript, pass these options to
`registerWebSockets`. Durations use milliseconds.
[Shared limits and close codes](../../contracts/README.md#bound-websocket-resources)

### Watch local session presence

Connect to `/ws/notes/session` in two signed-in tabs to receive your account's
local connection count and committed `notes.changed` messages. The controller
uses `presence`, `onPresence` and `channels.join`. After saving, the writer uses
`channels.publish` to send to that account. [Shared Notes session contract](../../contracts/README.md#watch-local-session-presence)

### Collaborate in a room

After migrating, open `/notes/rooms.html`. The lobby admits guests and the
members room requires a session. The studio also needs a grant from
`POST /api/rooms/studio/join`. Set `DEMO_ROOM_CODE` to override `draw-together`.

`defineWebSocket` sets access and validates commands. Use `channels.join`
after the history snapshot and `channels.publish` after committing chat and
drawings to MariaDB. The web process holds cursors and presence.
[Shared room contract](../../contracts/README.md#collaborate-in-a-room)

### Push results from a separate worker

With the Notes Redis queue configured, run `npm run queue -- notes:previews`
after the normal build. Set `DB3_NOTES_REALTIME_URL` on the worker and
`DB3_NOTES_REALTIME_TOKEN` on both roles. Subscribe to `preview.ready` on the
owned note, then fetch the committed receipt. On `SIGTERM` the worker stops
claiming and drains active previews and their publication attempts.
[Shared worker relay contract](../../contracts/README.md#push-results-from-a-separate-worker)

### Connect a machine client

Set `DB3_NOTES_MACHINE_GRANT_FILE` on the web role for `/ws/notes/machine`.
`defineWebSocket({ auth: 'token', ... })` verifies the explicit bearer and
its account scope. [Shared machine contract](../../contracts/README.md#connect-a-machine-client)

### Try the collaborative rooms

Run `npm run db:migrate` and open **Live rooms** in two tabs. Refresh to restore
drawings and the latest 50 messages from SQL. The public lobby uses guest display
names even for signed-in visitors. Members use the HttpOnly session cookie.
The studio uses `DEMO_ROOM_CODE` and checks the saved grant on actions and sends.

`RoomController.ts` validates actions. `registerCollaboration.ts` handles upgrade
cookies. `client/CollaborationDemo.vue` owns the browser UI. Forward `/ws` upgrades
through the proxy. The default public allowance is 64 sockets and 16 per direct
peer. A shared proxy counts as one peer, so set per-client limits at the edge.

Drawing commits on pointer release, with 200 points per stroke and 500 strokes
per room. Presence sends a snapshot and then updates. Cursors and memberships
live in the web process. Drain old sockets during blue/green replacement so
clients reconnect and reload saved state. Multiple room writers need shared
coordination. [Room behavior and deployment](../../contracts/README.md#collaborate-in-a-room)

### Read and update the inbox

After applying migrations with `npm run db:migrate`, start `npm run dev` and sign in.
Above the notebook, use **Send inbox message**, **Send toast** or **Send banner**.
The Notifications badge opens your stored inbox and shows its unread count.

- Inbox messages stay in the inbox without an alert.
- A new demo toast fades after six seconds; reloading does not replay old toasts.
- Banners survive reloads until **Dismiss banner** is clicked. Dismissal does not mark
  the item read or remove it from the inbox.
- **Mark read**, **Mark unread** and **Archive** persist independently. Use the
  pagination button for older messages and **Refresh** to fetch current state.

`server/http/inApp.ts` uses the authenticated session and `application.inApp`.
Pass `noteId` to try a note-scoped inbox and send a fixed, deduplicated notice
to its owner. The private `/ws/inbox` endpoint receives committed changes
through `InAppOptions.onChanged`. Reconnect and reload saved state over HTTP.
[Shared inbox contract](../../contracts/README.md#read-and-update-the-inbox)

### Deliver while a notice is unread

Set `DB3_NOTES_NOTIFICATION_OUTBOX` to a private directory and migrate.
Submit a note to `POST /api/notifications/demo`. The normal web host runs
its local worker and drains claimed sends on `SIGTERM`. For one claim in a
separate process, run `npm run queue -- queue:work --once --queue default`.
[Shared notification contract](../../contracts/README.md#deliver-while-a-notice-is-unread)

### Send a Web Push notification

Enable `DB3_NOTES_WEB_PUSH=1` with the same `APP_KEY` and `APP_ORIGIN` on
the web and worker processes, then run `npm run db:migrate`. Sign in, save
a note and open **Device notifications** to enrol this browser and queue a
review notice. Set `QUEUE_WORKER=false` on the web process to leave the
delivery for a separate worker.

```sh
node --import tsx server/queue.ts queue:work --once --queue default
```

Install `PushSubscriptionRecord` in the application migrations. Serve
`pushServiceWorkerSource` at the app root and use
`@db3.ai/app/push/client` to enrol a device from a user gesture. In the
authenticated endpoint, call `app().push.subscribe(userId, subscription, label)`
with the current user's ID. Call `app().push.unsubscribe(userId, endpoint)`
when that user removes the device.

```ts
await app().push.send(userId, { title: 'Note ready', body: 'Open your saved note.', href: '/', tag: 'notes' })
```

Use `toPush()` with `inApp` and `push` to apply the recipient's preference
and the existing unread gate.
[Framework setup](../../packages/app/src/push/README.md) ·
[Shared Web Push contract](../../contracts/README.md#send-a-web-push-notification)

### Send an Intercom notification

Install the optional `@db3.ai/notifications-intercom` package. Set
`INTERCOM_ACCESS_TOKEN` and set `INTERCOM_ADMIN_ID` for direct messages.
Save a Notes account, then run the operator command with a JSON request.

```sh
npm run db3 -- notes:intercom < notification.json
```

In application code, construct `IntercomNotifications` and call `send` for
an event or `sendMessage` for a direct message. Notes resolves the saved
account and confines action links to its configured `APP_ORIGIN`.
[TypeScript adapter](../../packages/notifications-intercom/README.md) ·
[Shared Intercom contract](../../contracts/README.md#send-an-intercom-notification)

## Workflows

### Configure a mail transport

Set `MAIL_TRANSPORT` and `MAIL_FROM`. Construct the app's sender with
`createMailFromEnv(process.env, { from: fallback })`.
[Shared mail settings](../../contracts/README.md#configure-a-mail-transport)

### Send transactional mail

Use `app().mail` with the file, Resend or Mailgun transport. Notes records
one-off delivery attempts at `POST /api/notifications/direct` in the local
demo. [Shared mail contract](../../contracts/README.md#send-transactional-mail)

### Preview metered usage

After migration, record and preview usage against `db3/billing.json`.

```sh
npm run db3 -- notes:usage:start workspace worker worker.small 2026-12-01T00:00:00Z
npm run db3 -- notes:usage:preview workspace 2026-12-01T03:00:00Z
```

[Shared metering contract](../../contracts/README.md#preview-metered-usage)

### Collect metered invoices

Migrate and record usage before closing a UTC month with the simulator.

```sh
DB3_NOTES_INVOICE_SIMULATION=1 npm run db3 -- notes:invoices invoice.json
```

[Shared invoice example](../../contracts/README.md#collect-metered-invoices) · [Billing API](../../packages/app/src/billing/README.md)

### Open Stripe billing

Configure the API key and install the Stripe adapter for a standalone starter.

```sh
DB3_NOTES_INVOICE_PROVIDER=stripe npm run db3 -- notes:invoices setup.json
```

[Shared Stripe contract](../../contracts/README.md#open-stripe-billing)

### Buy a credit pack with Stripe

Run a configured pack purchase for an owner or a named wallet. The signed
Checkout callback grants the credits. Use `credit-purchases` to read history.

```sh
DB3_NOTES_INVOICE_PROVIDER=stripe npm run db3 -- notes:invoices pack.json
```

[Shared credit pack example](../../contracts/README.md#buy-a-credit-pack-with-stripe)

### Buy a pack with a saved card

Pass an owner-scoped purchase key and reuse it to resume the same invoice.

```sh
DB3_NOTES_INVOICE_PROVIDER=stripe npm run db3 -- notes:invoices purchase.json
```

[Shared saved-card example](../../contracts/README.md#buy-a-pack-with-a-saved-card)

### Start a billing plan

Select Notes Basic from the trusted console, or open Stripe Checkout for the
first month of Notes Pro. Use `plan` to read the active selection and
`set-plan` with `null` to cancel. Credits already issued last through their period.

```sh
DB3_NOTES_INVOICE_SIMULATION=1 npm run db3 -- notes:invoices select-plan.json
DB3_NOTES_INVOICE_PROVIDER=stripe npm run db3 -- notes:invoices checkout-plan.json
```

Verified payment activates Notes Pro and grants credits. Metered billing
starts on the corresponding UTC day in the following month. Set
`DB3_NOTES_PLAN_STARTED_FILE` on the web role to record the latest activation
through a post-commit listener.
[Shared plan inputs and behavior](../../contracts/README.md#start-a-billing-plan)

### Check billing standing and spend

Use `account` to read the saved card and grace deadline. Run `spend` with a
signed monthly cost change to check a creation or resize.
[Shared billing policy example](../../contracts/README.md#check-billing-standing-and-spend)

### Receive signed invoice events

Set `DB3_NOTES_STRIPE_WEBHOOK_SECRET` to enable the callback. Add
`DB3_NOTES_STRIPE_API_KEY` for Checkout, saved-card and reversal events.
[Webhook contract](../../contracts/README.md#receive-signed-invoice-events)

### Run a Redis-backed queue

Configure `RedisQueueDriver` with an application prefix, register job
handlers and call `Queue.startWorker` on their queues. Transactional Notes
workflows and AI jobs use MariaDB.
Workers receive the saved payload unchanged.
[TypeScript queue configuration](../../packages/app/src/queue/README.md#drivers-and-shutdown) ·
[Shared Redis queue contract](../../contracts/README.md#shared-redis-queue)

### Generate a background job

Run `npx db3 queue:make-job ReviewSavedNoteJob` from the app root. Implement
the generated handler and register the class with `application.queue.registerJob`.
[Shared generation contract](../../contracts/README.md#generate-a-background-job)

### Dispatch a job from the console

Enable `DB3_NOTES_WORKSPACE_SUMMARY=1` before submitting a summary.

```sh
npx db3 queue:dispatch demo.refresh-workspace-summary '{}' --queue=notes-scheduled --tries=3
npx db3 queue:work --queue=notes-scheduled --once
```

The receipt identifies the delivery. `--delay` takes seconds. The payload is
a JSON object and defaults to `{}`.

[Shared dispatch contract](../../contracts/README.md#dispatch-a-job-from-the-console)

### Declare jobs in a feature app

Register `QueueableJob` classes in `jobs` with stable `jobName`s. Social uses
`schedule.job(...).hourly()`. Run `npx db3 scheduler:run NAME` for an extra delivery.
[Shared contract](../../contracts/README.md#declare-jobs-in-a-feature-app)

### Configure job retries

From a Notes handler with the workspace summary enabled, submit a delivery
with its own backoff and retry window.

```ts
import { app } from '@db3.ai/app/server';

const id = await app().queue.dispatch('demo.refresh-workspace-summary', {}, {
	queue: 'notes-scheduled',
	maxTries: 4,
	backoff: { strategy: 'exponential', initialSeconds: 6, maxSeconds: 24, jitter: true },
	retryUntilSeconds: 3600,
});
```

The worker ends delivery when another retry would miss the deadline.
`QueueRetryLaterError` defers work without spending a try. Pass
`retryUntilSeconds` to `retryFailed` for a new deadline.
[Shared retry contract](../../contracts/README.md#configure-job-retries)

### Inspect failed deliveries

`npm run db3 -- queue:failed --limit=25` lists failures as JSON.
Use `app().queue.failedJobs(25)` for full authorized records.
[Shared failure contract](../../contracts/README.md#inspect-failed-deliveries)

### Replay a failed queue job

Replay a repaired failure with `queue:retry FAILED_JOB_ID --tries=3 --delay=60`
or `app().queue.retryFailed(failedId, { queue: 'notes-repair', maxTries: 3 })`.
The replacement starts at attempt one and links its source in `payload.retryOf`.
[Shared queue replay contract](../../contracts/README.md#replay-a-failed-queue-job)

### Chain queue jobs

Supply the expected count and run one step at a time. Correct a failed check
before replay. On Redis, completing a step releases its successor in the same operation.

```sh
npm run db3 -- queue:chain-summary 3
npm run db3 -- queue:work --once --queue notes-summary-chain
```

[Shared chain contract](../../contracts/README.md#chain-queue-jobs)

### Batch queue jobs

`queue:batch-summary 3` queues a check and summary independently. Run a worker
on `notes-summary-batch`.
[Shared batch contract](../../contracts/README.md#batch-queue-jobs)

### Cancel a waiting delivery

Use the delivery ID returned by `queue:record-summary`. Cancellation
preserves the input and earlier attempts. Retry the same Redis delivery ID
if the history update fails.

```sh
npx db3 queue:cancel-delivery DELIVERY_ID
```

[Shared cancellation contract](../../contracts/README.md#cancel-a-waiting-delivery)

### Prune recorded job history

After migrating Notes, run the cleanup command. It prints the count of expired runs.

```sh
npx db3 queue:prune-runs
```

[Shared retention contract](../../contracts/README.md#prune-recorded-job-history)

### Queue a Notes preview

After applying the starter migrations, start the app with a private Redis or
Valkey URL and a dedicated prefix.

```sh
DB3_NOTES_QUEUE_URL=redis://127.0.0.1:6379 \
DB3_NOTES_QUEUE_PREFIX=notes_dev \
npm run dev
```

Submit `POST /api/notes/{id}/previews` with the signed-in session and
configured origin. Read the returned ID at `GET /api/notes/{id}/previews/{preview}`.
The worker reads the saved note and retains its preview for ten minutes.
Use `DB3_NOTES_QUEUE_WORKERS=0` on an HTTP producer paired with a separate
Notes process using the same database, Redis URL and queue prefix.
[Shared preview request and response](../../contracts/README.md#notes-queued-preview)

### Replay a Redis queue failure

After correcting the cause of a failed preview, point the queue console at
the Redis URL and prefix used by the Notes preview worker. Use the failed
delivery's ID and read the replacement through the same owner-scoped preview
route. The original failure remains available for inspection.

```sh
QUEUE_DRIVER=redis QUEUE_REDIS_URL="$DB3_NOTES_QUEUE_URL" \
QUEUE_REDIS_PREFIX="$DB3_NOTES_QUEUE_PREFIX" npx db3 queue:retry "$FAILED_JOB_ID"
```

Use `--queue`, `--delay` or `--tries` to select a destination queue, initial
delay or new attempt budget. `app().queue.retryFailed` uses the configured
driver and returns the replacement ID.

[Shared Redis replay contract](../../contracts/README.md#replay-a-redis-queue-failure)

### Run a queue worker from the console

Point the console at the Redis prefix used by the Notes preview producer.
Run a one-shot check from the same Notes project and database.

```sh
QUEUE_DRIVER=redis QUEUE_REDIS_URL="$DB3_NOTES_QUEUE_URL" \
QUEUE_REDIS_PREFIX="$DB3_NOTES_QUEUE_PREFIX" npx db3 queue:work --queue=notes-previews --once
```

Use `--queues` for a comma-separated list or `--queues='*'` for discovery.
`--exclude-queues` removes exact names. Without an explicit selection, the
worker uses its `DB3_QUEUES` profile, then `QUEUE_NAME` or `default`. An empty
profile requires an explicit selection. Use `--pool=previews,preview-repair`
to run both checked-in pools in one process. Use a single pool with `--once`.
The continuous worker drains its admitted attempts on shutdown.

[Shared worker contract](../../contracts/README.md#run-a-queue-worker-from-the-console)

### Run a MariaDB worker from the console

With the workspace summary enabled and the migrated Notes database configured,
check one delivery through the same worker command.

```sh
QUEUE_DRIVER=database npx db3 queue:work --queue=notes-scheduled --once
```

Use `--queues` and `--exclude-queues` for exact selection, or `--queues='*'`
to discover queues. `--pool=summaries,summary-repair` starts separate pools
in the same process. Omit `--once` for a continuous worker. The command
waits for admitted work on shutdown and prints the delivery identity after
settlement when `--verbose` is enabled.

[Shared MariaDB worker contract](../../contracts/README.md#run-a-mariadb-worker-from-the-console)

### Recover from a database outage

Keep the continuous MariaDB worker running. TypeScript logs connection errors
and retries on its worker interval. With the combined Notes role, `/health`
returns 503 until the database is reachable again.
[Recovery case](../../contracts/README.md#recover-from-a-database-outage)

### Configure a worker pool

`server/workflow/workerPools.ts` sets queues, concurrency, `intervalMs` and `stagger`.

```sh
QUEUE_DRIVER=database npx db3 queue:work --pool=summaries,summary-repair --name=notes-worker --interval=500 --max-jobs=2
```

Select pools with `Queue.startWorker`. Install `QueueWorkerRecord` from
`@db3.ai/app/queue` for `slots`, `busy`, `processed`, `failed`, `currentJobId`
and `currentQueue`.

[Shared worker settings](../../contracts/README.md#configure-a-worker-pool)

### Run combined or separate roles

For migrated Notes with `DB3_NOTES_WORKSPACE_SUMMARY=1` and `QUEUE_DRIVER=database`,
run HTTP and the two-slot summary pool together.

```sh
DB3_NOTES_WORKER_POOLS=summaries node --import tsx server/index.ts
```

For separate processes, `scheduler:keep` queues the next occurrences and exits.

```sh
DB3_QUEUES='' node --import tsx server/index.ts
npx db3 scheduler:keep
npx db3 queue:work --pool=summaries
```

[Shared process contract](../../contracts/README.md#run-combined-or-separate-roles)

### Notes webhook

Set `NOTE_INTAKE_TOKEN` in the server environment, then migrate and launch Notes.

```sh
npm run db:migrate
DB3_NOTES_WORKFLOW_WEBHOOKS=1 \
DB3_NOTES_FLOW_FILE=../../contracts/fixtures/note-intake.flow.json \
npm run dev
```

Send deliveries to `http://127.0.0.1:3001/_db3/flows/note-intake/web` in development.
[Request and response contract](../../contracts/README.md#notes-webhook)

### Notes hosted form

Submit a note at `http://127.0.0.1:3001/_db3/flows/note-intake/intake/form`
to start the private workflow.
[Hosted form contract](../../contracts/README.md#notes-hosted-form)

### Schedule a queued job

Register your application's job and give its schedule a stable name.

```ts
app.queue.registerJob(RefreshWorkspaceSummary);
app.scheduler.job(RefreshWorkspaceSummary).name('notes.workspace-summary').everyMinutes(15);
app.queue.startWorker({ queues: ['default'] });
```

Startup queues the next slot. A late job runs once and queues the next future
slot before invoking its handler. Use `scheduler:run notes.workspace-summary`
for an immediate run and `scheduler:history` for its outcome.
[Scheduler reference](../../packages/app/src/scheduler/README.md) ·
[Shared queued schedule contract](../../contracts/README.md#schedule-a-queued-job)

### Resolve a local scheduled time

Resolve the schedule in the user's IANA timezone. The default rejects skipped
and repeated times. Choose `earlier`, `later` or `compatible` to adjust them.

```ts
import { calendarDateInTimeZone, zonedDateTimeToIso } from '@db3.ai/pure/dates';

const zone = 'America/New_York';
const instant = zonedDateTimeToIso('2026-11-01T01:30', zone, 'later');
const day = calendarDateInTimeZone(new Date(instant), zone);
```

```sh
npx db3 notes:resolve-local-time 2026-11-01T01:30 America/New_York later
```

The command returns `2026-11-01T06:30:00Z` and local day `2026-11-01` without a database.
[Local scheduled time contract](../../contracts/README.md#resolve-a-local-scheduled-time)

### Operate the Notes schedule

Set `DB3_NOTES_WORKSPACE_SUMMARY=1` on each role, migrate and save a note for
the hourly count. Drain older deliveries from `default` when switching to `summaries`.

```sh
npm run db3 -- scheduler:list
npm run db3 -- scheduler:run demo.workspace-summary
npm run db3 -- queue:work --pool=summaries --once
npm run db3 -- scheduler:history --limit=1 --status=succeeded
```

Use `queue:record-summary` or dispatch `demo.record-workspace-summary` with
`{"tenantId":"notes-workspace"}` to `notes-scheduled`. The same worker saves the
result. Pass a runnable job factory to `scheduler.job` for a retained schedule.
[Notes scheduler operator contract](../../contracts/README.md#operate-the-notes-schedule)

### Notes scheduled workflow

Set `DB3_NOTES_FLOW_FILE=db3/flows` and `DB3_NOTES_WORKFLOW_WEBHOOKS=1` for web,
worker and console. Restart after file membership or calendar changes. Trigger
and child lookups read the current file contents.

Use `scheduler:list` and `scheduler:run flows.note-intake.daily`. Run it again
after fixing a failed start for a new receipt. `scheduler:history` survives
queue cleanup. Workers take `default` for starts and `flows` for steps. Custom
apps call `await app.flows.triggers.schedule(app.scheduler)` after loading definitions.
[Scheduled workflow contract](../../contracts/README.md#notes-scheduled-workflow)

### Edit workflow definition files

Import `FileFlowDefinitionStore` from `@db3.ai/app/flows` for version 2 files.
Read by ID and save with its revision. Use `expectedRevision: null` to create
only if the ID is absent.

```ts
const files = new FileFlowDefinitionStore({ root: directory });
const saved = await files.write(draft, { expectedRevision: revision });
```

Reload after `FlowDefinitionConflictError`. A rename keeps the file path.
The returned revision identifies the saved file.
[Shared file definition contract](../../contracts/README.md#edit-workflow-definition-files)

### Open the Notes Workflow Designer

Use `DB3_NOTES_WORKFLOW_WEBHOOKS=1` and `DB3_NOTES_FLOW_FILE=db3/flows`.
Set `APP_ADMIN_USER_ID` to a verified account and optionally pin its address
with `APP_ADMIN_EMAIL`. Open `/notes/workflows` within 15 minutes of sign-in.
Notes shows registered blocks and saves version 2 files. Reopen after a
revision conflict. Form changes apply on the next request. Restart workflow
roles after a schedule catalogue change.
[Shared Workflow Designer contract](../../contracts/README.md#open-the-notes-workflow-designer)

### Inspect and replay Notes workflow runs

Choose **Test run**, enter inputs and select **Start run**. A worker runs the
saved version. **Refresh runs** shows progress. Search Runs by ID or input,
filter by status and open a run for its graph, attempts and timeline.

**Replay original** uses the accepted definition. **Replay latest** uses the
current file by flow ID. Both link a new run and reuse its inputs. The Runs API
can replay the original after file withdrawal.
[Shared run contract](../../contracts/README.md#inspect-and-replay-notes-workflow-runs)

### Run an agent in a workflow

Point durable workflows at `DB3_NOTES_FLOW_FILE=db3/flows`. Test **Triage a note**.
`agent.run` asks `note-review` to classify the note and count its words.
Refresh to see the selected branch and linked conversation.
[Shared agent workflow contract](../../contracts/README.md#run-an-agent-in-a-workflow)

## Cloud

### Configure application logs

Set `PLATFORM_LOG_FILE` and `PLATFORM_LOG_FORMAT=json`.
Set `secretInput: true` to hide a route's request body.
Use `AppOptions.log.transports` for per-destination levels. Set
`DB3_NOTES_LOG_DIRECTORY` to try the Notes journal and
`DB3_NOTES_NOTIFICATION_OUTBOX` for local error mail.
[Logging settings and request correlation](../../contracts/README.md#application-logging)

### Check application readiness

Notes `/health` returns 200 for `ok` or `degraded`. Protected 503s carry a support reference.

```ts
application.health.register('database', databaseHealthCheck(application.db));
registerHealthRoute(server, { app: application });
```

Import the helpers from `@db3.ai/app/health` and `@db3.ai/app/health/fastify` respectively.
[Readiness contract](../../contracts/README.md#application-readiness)

### Inspect a database queue

In Cloud **Developer**, open the jobs process and select the queue's failed count.
[Cloud queue contract](../../contracts/README.md#inspect-a-database-queue)

### Inspect reverse proxy routes

Use `parseNginxRoutes` from `@db3.ai/pure/nginx` for upstreams and locations.
Notes reads configuration on standard input and reports the upstream roles.

```sh
printf 'server { location / { proxy_pass http://notes:3000; } }' | npx db3 notes:proxy-routes
```

[Proxy route contract](../../contracts/README.md#inspect-reverse-proxy-routes)

### Run release roles locally

Set MariaDB and the app origin.

```sh
npm run build
npm run db:migrate
DB3_QUEUES='' npm start
```

Cloud's web role runs jobs and schedules by default. For split roles, set
`"queues": []` on `web` and add
`{ "name": "queue", "kind": "queue", "script": "queue", "queues": ["*"] }`.
Start the worker locally with `npm run queue -- queue:work`.
[Shared release cases](../../contracts/README.md#cloud-release-roles)

### Open in Dock

Add this folder as a Dock project and start `web`. Open **Agents** to run,
resume or inspect a saved conversation.
[Dock project profile](../../contracts/README.md#dock-project-profile)

### Open in Studio

Open a Cloud environment in Studio to run its development script on a private
database. [Studio contract](../../contracts/README.md#studio-development-profile)

### List a release's agents

Run `npm run --silent agents` for the version 1 JSON catalogue. Export `agents`
and `tools` from `server/agents/index.ts`.
[Catalogue contract](../../contracts/README.md#list-a-releases-agents)

### Expand a schema before replacing the runtime

`npm run db:migrate` applies schema changes. Mark compatible authored files
with `export const phase = 'expand'`. Drain the roles and run
`npm run db3 -- apps:install social` for a feature upgrade. A compatible
earlier build can restart after the additive change.
[Shared expansion contract](../../contracts/README.md#expand-a-schema-before-replacing-the-runtime)

### Retire storage across releases

Deploy `db:make-migration --retire` before `--drop-retired`.
[Shared retirement contract](../../contracts/README.md#retire-storage-across-releases)

### Reverse an authored app migration

Drain and stop the installed release's producers and workers. Disable Social
and reverse its latest migration using a `down()` reviewed before installation.

```sh
npm run db3 -- apps:disable social
npm run db3 -- apps:rollback social
npm run db3 -- apps:install social
```

Review the affected data. After interrupted SQL, inspect the schema and Knex
ledger before retrying. Reinstall after reversal to apply the schema and
activate the app. The initial Social migration refuses reversal.
[Shared authored reversal](../../contracts/README.md#reverse-an-authored-app-migration)

### Before public deployment

Builds put server and worker code in `dist-server/`. Migrate before running
`NODE_ENV=production npm start` behind HTTPS. Set the exact `APP_ORIGIN`,
`HOST`/`PORT` and `TRUSTED_PROXIES`. Writes require the app origin. Session
cookies are HttpOnly, SameSite and Secure on HTTPS.

Configure registration, recovery, verified email and spending controls as needed.
Set CSP, backups, monitoring and secrets. Keep the Tiptap npm overrides.

The framework is MIT licensed. [DOM Studio carries its own licence](https://getdom.studio).

## AI

### Configure coding tools

Run `npx db3-agents --instructions` to read the installed guidance. Use
`npx db3-agents --update` to refresh the framework block in `AGENTS.md`.
[Shared guidance contract](../../contracts/README.md#configure-coding-tools)

### Add your own AI key

Put your own OpenAI API key in the **server's** `.env`:

```dotenv
OPENAI_API_KEY=your-own-key
OPENAI_MODEL=gpt-4.1-mini
```

Use a Responses-compatible model and keep the key in the server environment.
Restart `npm run dev` and click **Summarise with AI** on a saved note. The app
can serve notes before you configure a key.

Summaries send the note and title, with limits of 20,000 characters, 400 output
tokens and 60 seconds. Each user gets one active call and ten attempts per minute.
The app allows four concurrent calls. Timeouts can still be billed. Set spending
limits before public use.

The provider request uses `store: false`. The app saves usage in `AiRequest`
and history in `AiConversation` and `AiMessage`.
[AI guide](https://db3.ai/framework/docs/ai)
[Shared provider credentials contract](../../contracts/README.md#add-your-own-ai-key)

### Configure AI provider failover

Set `AI_PROVIDER_CHAIN=openai,openrouter` on web and workers. Configure each
key and set `OPENROUTER_MODEL`. Use `AI_PROVIDER_DISABLED` to skip an account.
Applications can choose `AIOptions.provider`, an agent's provider or the
`provider` on a direct call.
[Shared provider failover contract](../../contracts/README.md#configure-ai-provider-failover)

#### Select providers for a call or agent

Set `DB3_NOTES_SUMMARY_PROVIDERS` or `DB3_NOTES_ASSISTANT_PROVIDERS` to an
ordered selection. Pin a model per provider when needed. Blank inherits the
app's order and `[]` selects OpenAI. Agents can override `provider()`.

```ts
const provider = { openrouter: 'your-summary-model', openai: 'your-backup-model' } as const;
await application.ai.generateText({ input: 'Summarize these notes.', instructions: 'Use plain text.', provider });
```
[Shared provider selection contract](../../contracts/README.md#select-providers-for-a-call-or-agent)

#### Set a provider inactivity limit

Set `ai.timeoutMs` for provider inactivity. Notes reads
`DB3_NOTES_AI_INACTIVITY_TIMEOUT_MS`.
[Shared provider contract](../../contracts/README.md#set-a-provider-inactivity-limit)

#### Use hosted web search

Set `DB3_NOTES_WEB_SEARCH_MAX_CALLS=3` on web and workers. Register
`webSearchTool` on a Responses agent. Set `providerData.max_tool_calls`
and request `web_search_call.action.sources` in `providerData.include`.
[Shared hosted search contract](../../contracts/README.md#use-hosted-web-search)

#### Search a reference file collection

Set `DB3_NOTES_FILE_SEARCH_STORE` on web and workers to a vector store
all Notes users may read. Register `fileSearchTool(store, { maxNumResults: 3 })`.
Notes saves file citations and resumes on the same OpenAI account and model.
[Shared file search contract](../../contracts/README.md#search-a-reference-file-collection)

### Coordinate provider capacity

Apply the AI migrations and share MariaDB across web and workers. OpenAI uses
`AIRateLimiter`. Tracked calls record received headers in
`AiRequest.rateLimitSnapshot`.
[TypeScript rate-limit reference](../../packages/app/src/ai/README.md#providers-and-failover) ·
[Shared provider capacity contract](../../contracts/README.md#coordinate-provider-capacity)

### Reserve provider budget

Set `AIOptions.providerBudget` to reserve before dispatch with trusted
attribution. A hold can lower output or tighten the deadline. Throw to refuse
dispatch. Settle idempotently from the provider's response and retain uncertain
holds for reconciliation.
[TypeScript AI reference](../../packages/app/src/ai/README.md#cumulative-provider-budgets) ·
[Shared provider budget contract](../../contracts/README.md#reserve-provider-budget)

#### Budget Notes provider requests

Run `npm run db:migrate` and set the same `DB3_NOTES_AI_OUTPUT_BUDGET` on Notes
web and workers. It caps output over a note's lifetime. Set
`DB3_NOTES_AI_PROVIDER_TIMEOUT_SECONDS` from 1 to 120. The default is 120.

Use `npm run db3 -- notes:provider-budget:reconcile HOLD_ID OUTPUT_TOKENS`
with verified usage for an uncertain hold or an expired pending hold. A repeat
returns the recorded amount. Recovery prevents a second call for the saved turn.
For an older pending hold without a deadline, stop the original caller and obtain
its final provider count before running
`npm run db3 -- notes:provider-budget:recover-legacy HOLD_ID OUTPUT_TOKENS`.
[Shared Notes budget workflow](../../contracts/README.md#budget-notes-provider-requests)

### Spend AI credits

Save a wallet operation to `credits.json`. After migration, run
`npm run db3 -- notes:credits credits.json`.
[Input examples and credit contract](../../contracts/README.md#spend-ai-credits)

#### Refill a monthly allowance

Use `set-allowance` with `allowance.credits`. Supply `anchor` to follow a renewal
date. Set `firstPeriod` to `prorated` for a partial first grant.
[Shared monthly allowance contract](../../contracts/README.md#refill-a-monthly-allowance)

#### Refill a wallet automatically

Select a pack with `set-auto-top-up`. Set `DB3_NOTES_INVOICE_PROVIDER=stripe`
and the Notes Stripe API key on roles that spend or settle credits. In a
standalone project, install the optional `@db3.ai/billing-stripe` archive
prepared by the framework workspace. [Build the adapter archive](../../contracts/README.md#open-stripe-billing)
[Shared top-up example](../../contracts/README.md#refill-a-wallet-automatically)

#### Charge a queued agent run

Set `DB3_NOTES_AI_CREDITS=1` on Notes web and workers. Fund the owner's
`note:<id>` wallet in bucket `ai`. Set `DB3_NOTES_AI_MAX_CREDITS_PER_RUN`
to cap each run. In your app, configure `AIOptions.credits` with the bucket,
payer and optional `maxPerRun`. Failed and stopped turns settle saved usage.
[Queued credit contract](../../contracts/README.md#charge-a-queued-agent-run)

#### Charge a direct agent run

Configure `AIOptions.credits` and call `Agent.run` or `Agent.stream`.
Notes uses the same wallet and run cap for direct and queued turns.
[Direct credit contract](../../contracts/README.md#charge-a-direct-agent-run)

#### Charge provider calls made by tools

Use `application.ai.generateText` inside a registered tool. It inherits the
active attempt, actor and scope. Set `conversation: null` to keep the tool's
prompt in a separate transcript. With Notes AI credits enabled, the
`summarise_saved_note` tool uses the saved note and charges the parent receipt.
[Paid tool contract](../../contracts/README.md#charge-provider-calls-made-by-tools)

#### Finish cleanup with an empty wallet

Override `Agent.startsWithoutCredits()` for trusted cleanup. The saved work
still accrues a charge. With Notes AI credits enabled, run
`npm run db3 -- notes:handoff OWNER NOTE [QUEUE_KEY]`.
[Handoff contract](../../contracts/README.md#finish-cleanup-with-an-empty-wallet)

#### Check the account allowance

Set `DB3_NOTES_AI_ACCOUNT_ALLOWANCE=1` and fund `notes-ai` in bucket `ai`.
Use `AIOptions.allowance` to admit a saved request and `usage` to price it.
Suspended accounts fail new admission. Running calls can finish settlement.
[Account allowance contract](../../contracts/README.md#check-the-account-allowance)

### Track direct AI conversations

Summarise a saved note as text or as structured output with next steps. Pass
its conversation ID to group independent calls.

Call `application.ai.generateTextWithResponse` for plain text or
`application.ai.generateStructured` with a Zod schema for typed output.
Provide trusted `user`, `scope` and `agent` options. Set `conversation` to an
existing authorized ID or `saveAiResponse: false` for a transient call.
[Shared direct generation contract](../../contracts/README.md#track-direct-ai-conversations)

### Search saved AI conversations

Use `app.ai.conversations.list(reader, family, page)` with a conversation-view
policy, or `conversationTranscript` after authorizing a saved conversation.
[Shared history contract](../../contracts/README.md#search-saved-ai-conversations)

### Use earlier conversations in an agent

Set `DB3_NOTES_PAST_CONVERSATIONS=3` on Notes web and workers. In your own
agent, set `pastConversations` and optionally implement `onConversationSummarized`.
[Shared agent history contract](../../contracts/README.md#use-earlier-conversations-in-an-agent)

### Generate embeddings and illustrations

Set `DB3_NOTES_EMBEDDING_MODEL` or `DB3_NOTES_IMAGE_MODEL` to enable
generation. Save a vector with `retainResult: true`. Illustrations enter
the note's private attachments.

In your own app, use `application.ai.generateEmbedding` with `retainResult`
and `application.ai.generateImage` with an application-owned `store` callback.
[TypeScript AI reference](../../packages/app/src/ai/README.md#images-embeddings-and-structured-output) ·
[Shared Notes generation contract](../../contracts/README.md#generate-embeddings-and-illustrations)

### Prepare embedding passages

Preview an owned note's passages, then generate or recover a selected
embedding. Passages carry exact text, UTF-16 offsets, headings and token counts.

In your own app, call `chunkEmbeddingText(text, { context })` to prepare
provider input and `application.ai.generateEmbedding(passage.input, model)`
to generate a selected vector.
[Shared passage contract](../../contracts/README.md#prepare-embedding-passages)

### Find related notes

Configure a 1,536-component model and apply the Notes migrations. Send a
retained `requestId` to `/embedding-index` to index a note, or to `/related`
to rank matches for the same owner and model. `maxDistance` is inclusive.
Use zero for exact cosine matches. Tied matches sort by note ID.

In your own app, declare `field.vector({ dimensions: 1536 })` on a model.
Scope the query to the caller's data, then call `whereVectorSimilarTo` with
the field name, vector and optional `maxDistance`. Select the permitted
fields and the projected distance from the builder's `toKnex()` result.
[Shared related-notes contract](../../contracts/README.md#find-related-notes)

### Write and open a versioned workspace file

POST `{"path":"reports/brief.md","content":"# Launch brief"}` to
`/api/note-workspaces/{workspace}/files` with the owner session and Origin.
Keep `link` for the file and `version` to pin a revision.

Resolve the authorized library with `app.media.libraryFor` and write revisions
with `storeItemVersion`. Use `viewLink` and `parseViewLink` from `@db3.ai/app/views`.
Notes serves active content as a private download.

Apply the media migration before starting web and workers.
`deleteVersionedItem(library, itemId)` hides revisions and releases the path.
Retry disk cleanup by the original ID. New files get new links.
[Shared workspace file contract](../../contracts/README.md#write-and-open-a-versioned-workspace-file)

#### Write files from a queued workspace agent

Queue the request with the owner's session and Origin. Run the Notes worker
and read the run receipt. Reuse its `conversationId` to ask for a revision.
The file list's `writtenBy` identifies the writer.

Return `fileViewKind({ library })` from `views()` using an authorized library.
Register the agent on web and workers. `storeItemVersion` shares a stable
item between web and agent writes. A worker can restore a committed version
from the original tool call's receipt.
[Shared queued file contract](../../contracts/README.md#write-files-from-a-queued-workspace-agent)

#### Generate an image in a workspace

Set `DB3_NOTES_WORKSPACE_IMAGE_TOOL=1` on web and workers to let the
workspace agent save a private PNG version under `/generated`.
[Shared image tool contract](../../contracts/README.md#generate-an-image-in-a-workspace)

### Run a browser computer check

Open a loopback Notes page in a dedicated browser session. Start with a
screenshot, then use viewport coordinates and check the final page.
The application owns the browser and the approval policy.
[Shared browser computer contract](../../contracts/README.md#run-a-browser-computer-check)


### Run a file-defined agent

Edit `agent.json` and `instructions.md` in `db3/agents/note-review`.
Give `DefinedAgent` registered tools and trusted context, then call `run(prompt)`.
[Tool registration](server/agents/index.ts) ·
[Shared file-defined agent contract](../../contracts/README.md#file-defined-notes-agent)

### Extend an agent in code

Run `new NoteReview(context).run(prompt)`. `defineAgent({ from: 'note-review', … })`
inherits current file settings. Notes adds a reply rule and selects one tool.
[Notes policy](server/agents/NoteReview.ts) · [Shared override contract](../../contracts/README.md#extend-an-agent-in-code)

### Give an agent a scoped app route

Use `appTools` with `appAgentTools` inside an agent, or `registerAppMcp` for MCP.
[Shared scoped tools contract](../../contracts/README.md#give-an-agent-a-scoped-app-route)

### Use agent skills

Set `DB3_NOTES_ASSISTANT_SKILLS=design-direction` on web and worker roles.
`Agent.skills()` selects the guides.
[Shared skill contract](../../contracts/README.md#use-agent-skills)

#### Prepare a coding workspace

Call `workspaceSkills(workspace)`, `installSkills(workspace, skills, cachePath)`
and `recoverSkillsInstallation(workspace, cachePath)` through the workspace runner.
[Shared workspace contract](../../contracts/README.md#prepare-a-coding-workspace)

### Save or remove an agent

Use `FileAgentDefinitionStore` with `db3/agents`. Read the revision, then pass it
to `store.write(input, { expectedRevision })` or `store.remove(name, expectedRevision)`.
Create with `expectedRevision: null`. Stop writers before `store.recover(name)`.
[Shared editing contract](../../contracts/README.md#edit-an-agent)

### Register queued agent constructors

Install the same constructor and model names in the web and worker roles.
The worker restores the request and checks current resource access.

```ts
registerQueuedAgent('NoteAssistant', NoteAssistant);
const receipt = await assistant.queue(prompt, { idempotencyKey: key });
```

[Shared queued agent contract](../../contracts/README.md#register-queued-agent-constructors)

### Run an agent from the console

```sh
npm run db3 -- agents:run note-review --message "Count the words in one two" --context '{"language":"Welsh"}'
```

The command streams JSON lines using the configured provider and database.
Resume with `--conversation` and the same trusted context.
[Shared console contract](../../contracts/README.md#run-an-agent-from-the-console)

### Preview an agent request

```sh
npm run db3 -- notes:handoff-preview OWNER NOTE
```

Use the saved note's owner and ID. In your app, call
`await agent.input(message).previewRequest()` with trusted context.
[Shared request preview contract](../../contracts/README.md#preview-an-agent-request)

### Build an agent's model input

Override `Agent.buildInput(context)` to add trusted context. Keep prior turns
with `context.previousMessages`.

```sh
npm run db3 -- notes:handoff-preview OWNER NOTE --image=FILE_ID
npm run db3 -- notes:handoff OWNER NOTE QUEUE_KEY --image=FILE_ID
```

[Shared input builder contract](../../contracts/README.md#build-an-agents-model-input)

### Prepare a queued agent and approve its output

Override `beforeQueuedRun(root, conversation)` and `afterFinalOutput(state, output)`
on `Agent`. Read the approved references from the root's `response.outputMetadata`.
Throw `QueueTerminalError` for a permanent queued refusal.
[Shared lifecycle contract](../../contracts/README.md#prepare-a-queued-agent-and-approve-its-output)

### Observe a queued workspace agent

Open in `beforeQueuedRun` and release in `runQueued` with `finally`.
Use `onSteered` and `onQueuedEvent` for activity, and `beforeQueuedCompletion` for app checks.
[Shared workspace lifecycle](../../contracts/README.md#observe-a-queued-workspace-agent)

### Edit workspace files with an agent

Set `DB3_NOTES_CODING_ROOT` and run
`npm run db3 -- agents:run note-file-editor --message "Update release.md"`.
Set `DB3_NOTES_SHELL_RUNNER` to an absolute executable path to enable commands.
In an app, register `codingFileEditor` and `codingShellTool` with the workspace
and add `codingPlanTool()` to show the agent's plan.

Use `codingTools(workspace)` for long builds. Each agent run owns its commands.
After 30 seconds the model can call `running_command` with the returned ID
and action `wait` or `stop`. The workspace must enforce filesystem and process
isolation. Read private Word pictures using `app().media.documentImages(file)`
only after checking access to the source file.
[Shared coding tool contract](../../contracts/README.md#edit-workspace-files-with-an-agent)

#### Inspect workspace images

Ask the Notes agent to inspect `shot.png`. A custom agent can register
`codingImageViewer` with an authorized `readImage` adapter.
[Shared image contract](../../contracts/README.md#inspect-workspace-images)

### Build a defensive security review agent

Attach a redacted UTF-8 report to a private note. Send a bodyless
`POST /api/notes/{id}/attachments/{fileId}/security-review` from the signed-in origin.
The receipt links the findings to the attachment and its SHA-256.
[TypeScript agent](server/ai/SecurityReviewAgent.ts) ·
[Shared review contract](../../contracts/README.md#build-a-defensive-security-review-agent)

### Notes AI conversation

Ask an owned note a question with `POST /api/notes/{id}/conversation`.
Reuse `conversationId` to continue or reload history.
[Shared request and history contract](../../contracts/README.md#notes-ai-conversation)
[TypeScript Notes routes](server/ai/noteConversations.ts)

#### Inspect AI usage

Read `/runs/{requestId}/usage` within the owned conversation for saved token
and cost totals. Use `AiRequest.runCostSummary` after authorizing the request.
Use the root request ID as an idempotency key in `Agent.settleUsage`.
[Shared usage contract](../../contracts/README.md#inspect-ai-usage)

#### Queue a turn

The queue endpoint returns a durable receipt. Run a worker for the default
queue. Web and worker register `AgentRunJob` and `NoteAssistant`, and the
worker reloads the owned note before starting the turn.
[Shared queued conversation contract](../../contracts/README.md#queue-a-turn)

#### Stop a conversation

After authorizing the note, call `Ai.conversations.stop`. The writer fence
aborts the worker's provider request. Continue with a fresh submission key.
[Shared stop contract](../../contracts/README.md#stop-a-conversation)

#### Steer a conversation

Authorize the note and pass the conversation ID, text, file IDs and key to
`Ai.conversations.steer`. The next model call receives the guidance. Unread
guidance and files become a follow-up.
[Shared steering contract](../../contracts/README.md#steer-a-conversation)

#### Attach an image to an AI turn

Upload a raster image with its content type. Pass its managed ID in `files`
when asking, queuing or steering. `NoteAssistant.input(message, files)`
retains the ID and resolves the image for the model call.
[Shared image request](../../contracts/README.md#attach-an-image-to-an-ai-turn)

#### Attach a document to an AI turn

Upload a document with its content type and send the managed ID in `files`.
`NoteAssistant.input(message, files)` uses the existing OpenAI Responses
provider and keeps the uploaded ID under the matching provider account.
[Shared document request](../../contracts/README.md#attach-a-document-to-an-ai-turn)

#### Read spreadsheet rows in an AI turn

`read_attached_rows` uses `app.media.readRows` for attached CSV, TSV or
XLSX files, including rows beyond the provider preview.
[Shared spreadsheet tool](../../contracts/README.md#read-spreadsheet-rows-in-an-ai-turn)

#### Compact a long AI conversation

Set `DB3_NOTES_COMPACT_AFTER_TOKENS` on web and worker. Custom Responses
agents set `contextManagement.compactThreshold` in `modelSettings()`.
Continue the same conversation and read its full history through Notes.
[Shared compaction contract](../../contracts/README.md#compact-a-long-ai-conversation)

#### Inspect conversation context

Set `DB3_NOTES_CONTEXT_WINDOW_TOKENS` to the capacity of `OPENAI_MODEL`.
Read `context` and subscribe to `context.changed` for measurements.
Custom agents override `contextWindowTokens(model)`.
[Shared context contract](../../contracts/README.md#inspect-conversation-context)

#### Read a saved conversation snapshot

`createAgentConversationHttp` reads through
`application.ai.conversations.load(actor, { conversationId, view, before })`.
Use `older` as the next cursor. The `status` view omits the transcript.
[Shared snapshot contract](../../contracts/README.md#read-a-saved-conversation-snapshot)

#### Notify the user about a conversation

Set `DB3_NOTES_AGENT_ATTENTION=1` on the web and worker. Configure
`ai.streaming.attention.target` in another app to choose the scope and
link. The worker saves attention even after the reader leaves.
Opening the chat reads its inbox notice.
[Conversation attention contract](../../contracts/README.md#notify-the-user-about-a-conversation)

#### Reconnect to a running conversation

Feed `ai:conversation:{conversationId}:conversation` frames from `/ws/notes`
to `AgentConversationClient`. On subscription, reload the saved snapshot.
Use the private relay with a separate worker.
[Shared reconnect contract](../../contracts/README.md#reconnect-to-a-running-conversation)

#### Use the Notes assistant in the browser

Choose **Ask about this note**, then open a saved conversation or start one.
The page uses `createAgentConversation` to queue, stream, reload and stop.
After editing its source, run `npm run build:notes-assistant`.
[Shared browser contract](../../contracts/README.md#use-the-notes-assistant-in-the-browser)

#### Recover from the context limit

On a failed Notes run, check `error.code` for `context_length_exceeded`.
The framework keeps the result terminal and preserves its saved transcript.
For a deliberate continuation, send a new question with the same conversation
ID. The foreground HTTP response also carries the safe code.
[Shared recovery contract](../../contracts/README.md#recover-from-the-context-limit)

## Authentication and Security

### Prepare an application key

Run `npm run db3 -- security:ensure-key` to save `APP_KEY` for web and workers.
[Shared key contract](../../contracts/README.md#prepare-an-application-key)

### Store encrypted model settings

Declare `field.encryptedJson({ selectedByDefault: false })`. Use
`.withField('settings')` for authorized reads and `null` to clear optional values.
Use `validationRules({ includeHidden: true })` for allowlisted edits.
[Encrypted field contract](../../contracts/README.md#store-encrypted-model-settings)

### Activate a workspace feature

Migrate and stop Notes before `npm run db3 -- apps:install workspace_notes`.
Create and list owned workspaces at `/api/note-workspaces`. Enable a workspace
with `PUT {"active":true}` on its `/plugin` path. Read or write via `/memo`.
Deactivation keeps the memo.
[Shared scoped activation contract](../../contracts/README.md#activate-a-workspace-feature)

### Email a workspace memo

[Send the owner's saved memo with its workspace key](../../contracts/README.md#email-a-workspace-memo)

### Extend the account model

Set `auth.identityModel` to a migrated `UserIdentity` extension.
[Identity fields and Notes preferences](../../contracts/README.md#extend-the-account-model)

### Extend the provider model

Set `auth.providerModel` to an `AuthProvider` subclass and assign app fields in `save()`.
[Provider model contract](../../contracts/README.md#extend-the-provider-model)

### Extend the session model

Set `auth.tokenModel` to an `AuthToken` subclass. Assign app fields in
`save()` before calling `super.save()`.
[Session model contract](../../contracts/README.md#extend-the-session-model)

### Extend the recovery model

Set `auth.passwordResetTokenModel` to a `PasswordResetToken` subclass.
Assign app fields in `save()`.
[Recovery model contract](../../contracts/README.md#extend-the-recovery-model)

### Extend the two-factor model

Set `auth.twoFactorModel` to an `AuthTwoFactor` subclass. Assign app fields
in `save()` and apply removal policy in `delete()`.
[Two-factor model contract](../../contracts/README.md#extend-the-two-factor-model)

### Store private password fields

```ts
password: field.password({ column: 'review_hash', required: true, minLength: 16, length: 320 }),
```

Verify through the bound `PasswordField`. Blank input cancels a pending change.
[Private password contract](../../contracts/README.md#store-private-password-fields)

### Use an application password verifier

Set `auth.passwordHash` on `new App({ auth: { passwordHash } })`. The provider
implements `PasswordHash` and can verify earlier stored credentials alongside
the db3 scrypt format written by account flows.
[Shared password verifier contract](../../contracts/README.md#use-an-application-password-verifier)

### Limit failed password sign-ins

Notes suspends sign-in for 15 minutes after 20 failures. Change
`AUTH_PASSWORD_SUSPENSION_MAX_ATTEMPTS`, `AUTH_PASSWORD_SUSPENSION_DURATION_MS`
or the password provider's `suspension` option.
[Suspension contract](../../contracts/README.md#limit-failed-password-sign-ins)

### Change a signed-in password

In **Signed-in devices**, enter both passwords. Sign in again when prompted.

```ts
const changed = await application.auth.changePasswordProvider(user, currentPassword, password);
```

Auth revokes the account's prior sessions and outstanding proofs on commit.
[Shared password-change contract](../../contracts/README.md#change-a-signed-in-password)

### Issue a session from verified authentication

```ts
const issued = await application.auth.createToken(verifiedUser, {
	expiresAt: new Date('2042-04-05T12:23:45Z'),
	userAgent: request.headers['user-agent'],
});
```

`expiresAt` takes precedence over `expiresInMs`. Pass `null` for no expiry.
In Notes, `DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE=1` uses `changePasswordAndCreateToken`.
[Shared session issuance contract](../../contracts/README.md#issue-a-session-from-verified-authentication)

### Recover a password

Set `DB3_NOTES_RECOVERY_OUTBOX` to a private directory. Run `npm run db:migrate`
and `npm run dev`. Choose **Forgot password?** or call `POST /api/password/forgot`.
The worker writes the code to private JSON. Use **I have a reset code** or
`POST /api/password/reset` to replace the password and revoke prior sessions and proofs.
[Shared recovery contract](../../contracts/README.md#notes-password-recovery)

### Set a recovery link deadline

```ts
const proof = await application.auth.createPasswordResetToken(user, { expiresInMs: 15 * 60_000 });
```

`expiresAt` takes precedence. Pass the same options when issuing in a transaction.
[Recovery deadline contract](../../contracts/README.md#set-a-recovery-link-deadline)

### Recover a password through mail

Choose `resend` or `mailgun` in `DB3_NOTES_RECOVERY_PROVIDER` and leave the
outbox unset. Use the loopback settings under Workflows and a shared `APP_KEY`.
Apply migrations. Run one job with `npm run queue -- queue:work --once --queue notes-recovery`.
Open the email link and paste the separately supplied code. Set `APP_ORIGIN`
on the worker to the browser-facing origin.
[Shared mail recovery contract](../../contracts/README.md#recover-a-password-through-mail)

### Manage sign-in providers

List with `GET /api/auth/providers`. After fresh sign-in, link with
`POST /api/auth/providers/{provider}`, add a password at
`POST /api/auth/providers/password`, or remove with `DELETE /api/auth/providers/{id}`.
Keep one method. Submit proof to `POST /api/auth/sign-in/{provider}`.
[Shared provider contract](../../contracts/README.md#notes-sign-in-providers)

### Declare sign-in providers

Declare providers with stable names at startup. Disabled providers retain
their saved links and existing sessions.

```ts
const application = new App({
	auth: {
		providers: {
			password: { driver: 'password', suspension: { maxFailedAttempts: 20 } },
			google: clientIds.length > 0 ? { driver: 'google', clientIds } : false,
		},
		allowProviderRegistration: email => email !== reservedAdminEmail,
	},
});
```

Inspect enabled names with `application.auth.configuredProviders()` and
register custom verifiers by link name. Notes enables Google with trusted
client IDs. The sign-up policy receives the canonical email and reserves
`APP_ADMIN_EMAIL` for host provisioning.

To delegate password sign-in, place an application-owned `AuthProviderDriver`
instance at `auth.providers.password`. Password sign-in passes the submitted
credentials to that driver. Auth still owns the account link, session and
second-factor check. The external system owns password changes.
[Shared provider declaration contract](../../contracts/README.md#declare-sign-in-providers)

### Configure Google sign-in

Set `GOOGLE_AUTH_CLIENT_ID`. Add trusted IDs with `GOOGLE_AUTH_CLIENT_IDS`
and restrict Workspace access with `GOOGLE_AUTH_HOSTED_DOMAIN`. Send the
Google credential to `POST /api/auth/sign-in/google`. The app config uses
`GoogleAuthProvider` for proof verification.
[Shared Google sign-in contract](../../contracts/README.md#configure-google-sign-in)

### Persist verified provider metadata

`AuthProvider` stores the verified link profile. Use `UserIdentity.emailVerifiedAt`
and `avatarUrl` for the account's own email proof and avatar.
[Shared metadata contract](../../contracts/README.md#persist-verified-provider-metadata)

### Set up two-factor sign-in

Set a persistent `APP_KEY` and apply migrations. After signing in, request
`POST /api/account/two-factor/start`. Open the `uri` in an authenticator and
submit its code at `/api/account/two-factor/confirm`. Save the ten recovery
codes privately. At sign-in, send `twoFactor` as `challenge` with a fresh
authenticator or recovery `code` to `POST /api/login/two-factor` for a session.
[Shared two-factor contract](../../contracts/README.md#notes-two-factor-sign-in)

### Register and use a passkey

Set `DB3_NOTES_PASSKEYS=1`, a persistent `APP_KEY`, and the exact browser
`APP_ORIGIN`. Use HTTPS or HTTP on localhost. Run `npm run db:migrate`,
sign in to Notes, open **Passkeys**, and select **Add passkey**. The same
page lists, renames, and removes credentials. Use **Sign in with a passkey**
on the sign-in form.

Hosts set `auth.passkeys` with `name` and `origin` and install the optional
`@simplewebauthn/server` verifier. Use `app.auth.passkeys` for ceremonies
and `app.auth.issueTokenForPasskey` for atomic session issuance.
[Shared passkey contract](../../contracts/README.md#notes-passkeys)

### Manage signed-in devices

Open **Signed-in devices** in Notes to see the current session and sign out
one device or every device.

```ts
const sessions = (await app.auth.tokensFor(user)).map(token => token.toSessionData());
```

Use `app.auth.token?.id` in the request context to mark the calling session.
[Shared device session contract](../../contracts/README.md#manage-signed-in-devices)

#### Reuse bearer checks in a request

Use `app.requestContext.run` to open a scope in custom HTTP adapters.
[Bearer scope contract](../../contracts/README.md#reuse-bearer-checks-in-a-request)

### Merge two accounts

Ask the person to confirm which account survives and sign in to both accounts.
Use the sessions issued after any required authenticator steps. Supply the
application's data transfer through the transaction passed to `moveData`.

```ts
await app.auth.mergeUsers(String(source.user.id), destination.user, {
	sessions: {
		sourceToken: source.token,
		destinationToken: destination.token,
		maxAgeMs: 15 * 60_000,
	},
	moveData: async (transaction, from, into) => {
		await transaction('notebooks').where('owner_id', from).update({ owner_id: into });
	},
});
```

Set a persistent `APP_KEY`, sign in to the account to keep and open **Merge
accounts**. Verify the source using its password or linked Google account,
complete any authenticator step and confirm the two accounts shown. The
confirmation expires after five minutes. The API also accepts two completed
sign-ins within 15 minutes.
[Account merge contract](../../contracts/README.md#merge-two-accounts) ·
[Notes browser flow](../../contracts/README.md#merge-two-notes-accounts-in-the-browser)
