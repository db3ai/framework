# Changelog

Notable changes to the public DB3 framework packages will be recorded here.
Pure, App and Create use one lockstep version and one release entry.

## [Unreleased]

## [0.1.2] - 2026-12-24

- App Redis queues accept ordinary jobs from Go and Rust v0.1.0. Claims preserve
	the submitted JSON and use Redis time and a unique token to protect each attempt.
- Workers can retain a result and advance a same-queue chain when the current
	lease completes. A stale worker cannot settle a later attempt.
- Upgrade producers and workers together. Prefer a new Redis prefix while
	older pools drain. App 0.1.1 cannot read the new records. The new reader
	accepts older jobs and respects active reservations.

## [0.1.1] - 2026-11-07

- Require a provisioned, verified administrator and a recent sign-in for Starter
	app management; restrict trusted proxy addresses and bound password suspensions.
- Limit public WebSocket admission and send presence changes rather than full
	presence lists.
- Bound serializer state and model lookups, reject unsafe storage paths, document
	head attributes, redirects and cross-library media attachments.
- Verify the Codacy uploader and executable before CI makes credentials available.
- Raise minimum versions for patched HTTP, schema and development-server dependencies
	and refresh the release lockfile.

## [0.1.0] - 2026-10-11

- Release Pure, App and Create together without the beta suffix on npm `latest`.
- Pin the release runner to npm 11.15.0, preserving the package inspection JSON
	contract while enabling OIDC trusted publishing. The beta.5 candidate was not
	published after npm 12 changed that contract.
- Establish the `0.1.x` maintenance line and document the standard registry
	installation and automatic GitHub release process.
- Include the UTC/timezone handling, framework improvements and trusted
	publishing introduced in the preceding beta releases.

## [0.1.0-beta.5] - 2026-10-11

- Publish Pure, App and Create automatically after a GitHub release passes the
	full source, coverage and installed-consumer checks, using npm trusted publishing.
- Retain provenance, validate annotated release tags and release-line ancestry,
	and recover partial publications only when existing package bytes match.
- Verify public archive availability and integrity after npm accepts publication.

## [0.1.0-beta.4] - 2026-10-10

- Add explicit UTC parsing, named-timezone formatting and calendar dates, and
	local scheduling conversion with explicit daylight-saving ambiguity policies.
- Configure default database connections for UTC and make timestamp fields
	interpret offset-free ISO/SQL values as UTC. Locale date strings are rejected;
	applications must resolve local scheduling input before assigning timestamps.
	Existing incorrectly encoded database values require a separate migration.
- Improve development logs with queue-state/job highlighting and support for
	forced colour in process-manager output.
- Include AI service-tier selection and costing, provider-admission isolation,
	bounded request recovery, configurable exception-email transports, and bounded
	concurrent WebSocket sends added since the previous release candidate.
- Include retained runnable jobs, worker presence, updated framework examples,
	and the independently packaged documentation runtime.
- Add Dock as a local process-manager application with live terminals, process
	discovery, project controls and an isolated Electron shell. Dock remains outside
	the published framework packages and generated starter.
- Refresh generated documentation and verify timezone helpers through the
	installed-package runtime and TypeScript consumer checks.
- Release Pure, App and Create together through the manual `next` channel;
	workspace development versions remain unchanged by the manual publisher.

## [0.1.0-beta.3] - 2026-09-28

- Include the beta 2 feature set below and correct the public Git filename of
	`flowValueValidator.ts` so Linux checkouts resolve the Flow imports.
- Beta 2 was tagged as a candidate but was not published to npm after the
	clean Linux source check exposed the filename mismatch. Its tag is retained.

## [0.1.0-beta.2] - 2026-09-27

- Add discoverable feature apps with app-owned services, routes, migrations,
	CLI lifecycle commands, navigation contributions and a starter administration UI.
- Add WebSocket channels, shared state, presence and authenticated inbox
	invalidation, with runnable collaboration examples in the starter.
- Harden outbound URL access, password authentication, public error responses,
	transaction-aware inbox updates and scheduler recovery.
- Expand framework guides and executable examples, including public-import and
	generated-application release checks.
- Keep the optional local Electron experiment outside generated web applications.

- Resolve app migrations and the schema snapshot by convention under
	`server/database/`. Keep only the model registry in app migration configuration
	and remove the starter's `migrations.ts` settings file. Capture `App.directory`
	once so lazy services and transactions retain the correct app root.
- Add a shared `db3` CLI runner with service-owned commands, lazy app startup,
	help, argument validation and cleanup. Register starter database commands in
	`server/cli.config.ts` and remove its app-owned CLI executable.
- Use `service:action` commands with one action file per command, explicit service
	indexes, named parameters and app context. Expose `app().db.migrations` and
	direct database actions for command-line and application callers.
- Make `apps/starter` the runnable framework playground and sole source for the
	app creator, with clean template packaging, public workspace export and checks
	for both workspace and standalone generated applications.
- Use sibling `client/` and `server/` directories in the starter and generated
	apps, with migrations and schema snapshots under `server/database/`, establishing
	the default layout for new framework applications.

- Use the public `@db3.ai/app` and `@db3.ai/pure` names in development workspaces,
  examples and tests; preserve those imports through packaging and documentation.
- Replace the text-only AI client with the app-level `Ai` service and `Agent`
  classes: function calls, streaming, persisted conversations, images,
  embeddings, structured output, request tracking, usage and provider failover.
- Ship extensible ActiveRecord conversation, message, request and rate-limit
  models. Calls made inside agent tools retain their parent request.
- Add `db3 queue:make-job` and a shared job-scaffolding operation for editor integrations.
- Include Create in package staging and validate its generated application
  against the installed tarballs, including the AI examples and job template.
- Preserve application context types in shared agent tool helpers and ship the
  pinned SDK's Node declaration compatibility with strict consumer verification.

- Declare the TypeScript migration-test loader as an App development dependency
  so clean framework checkouts do not rely on a parent workspace's installation.

This is a preview release with evolving APIs. Follow the release verification
and publication requirements in `packages/app/RELEASING.md`.
