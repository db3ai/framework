# db3 Framework for TypeScript, Go and Rust

Draft for review · 11 December 2026

Make db3 Framework available in TypeScript on Node.js, Go and Rust. Each edition
should feel native to its language and offer the same documented behaviour for
every capability it claims. Maintain one set of behavioural contracts and one
documentation structure, with runnable examples for each edition.

Laravel released its Rust beta on 1 December and its Go beta on 2 December.
Both use language-native APIs and put the same subjects in nearly the same order
in their documentation. db3 can follow that approach and make the extent of
parity verifiable for every release.
[Rust announcement](https://laravel.com/blog/introducing-laravel-for-rust) ·
[Go announcement](https://laravel.com/blog/introducing-laravel-for-go) ·
[Rust docs](https://laravel.com/rust/docs) · [Go docs](https://laravel.com/go/docs)

## Starting point

| Edition | What exists | First work |
| --- | --- | --- |
| TypeScript | The public framework, starter, package release tooling and `/framework` documentation site. Guides already link runnable examples to tests. | Review current behaviour and use it to seed the shared contracts. Extend the existing documentation registry. |
| Rust | The local `db3-framework-rust` Cargo workspace contains a starter, a runnable Vue demo and implementations covering app composition, field-composed records, auth, migrations, queues, scheduling, storage, AI and flows. `PORTING.md` records remaining gaps. The checkout has no commits or configured remote. | Preserve and version the existing work, then run it against the shared suite. Package a clean preview and write the guides that match it. |
| Go | The workspace and connected `db3ai` GitHub repositories revealed no Go edition. | Build the first contract-backed starter using Go's `net/http`, `context` and `database/sql`. Add services in the order the starter needs them. |

The public framework repository owns the documentation and framework packages.
Cloud and Studio can consume these editions through their existing product
boundaries. The initial preview can use the same Vue client and application
workflow in each edition, with the backend built by its own toolchain.
[Framework docs source](https://github.com/db3ai/framework/tree/main/apps/framework) ·
[Cloud system map](https://github.com/db3ai/db3.ai/blob/main/ARCHITECTURE.md)

## Shared application lifecycle

Create one long-lived `App` per process. It owns configuration, shared services,
connection pools and cleanup. Each request and job gets its own identity,
deadline and cancellation context. Define the web, worker and scheduler roles
from the same application so they can run together locally and scale
independently in production. Node's event loop, Go's goroutines and Rust's async
tasks can all implement that lifecycle.

Specify the observable lifecycle before standardising commands or health
routes. For example, readiness means required dependencies are ready and the
role can take work. On shutdown, withdraw readiness and stop admitting work,
drain within a configured deadline, account for unfinished jobs, and close
owned resources. Migrations run as an explicit release step. Contract tests
cover a failed start, an in-flight request or job during shutdown, and recovery
after a worker exits before acknowledgement.

## The shared contracts

Start with a `contracts/` directory in `db3ai/framework`, with ownership by
service. Each contract has a stable capability ID, a normative description,
fixture IDs, a documentation ID and any versioned data format it exposes. Use
JSON Schema for portable manifests, payloads and envelopes. Use behaviour
specifications and executable scenarios for lifecycle, failure, side effects
and concurrency. Use OpenAPI where a shared HTTP API has consumers.

| Contract | What to specify |
| --- | --- |
| Application and deployment | Configuration precedence, app/service lifecycle, roles, health and shutdown, manifest fields, command discovery and exit status. |
| HTTP and request context | Validation and error shapes, request identity, scoping, authorization, cancellation and stream termination. Specify omitted values separately from explicit nulls. |
| Field-composed records | Field-owned input, validation, database encoding, hydration and public projection. Define dirty state and what happens after failed persistence. |
| Persistent work | Versioned job payloads, when dispatch acknowledges durable acceptance, retry and lease rules, terminal outcomes, scheduling across replicas and idempotency expectations. |
| Interchange | Any format we explicitly promise other editions can read or produce, such as a job envelope, a flow definition or a client-facing event. Specify compatibility for old data and rolling upgrades for each format. |

The TypeScript implementation is the starting evidence. Once reviewed, the
contract and its tests govern all three editions. Public interfaces can differ
in spelling and types. For fields, TypeScript can use its existing field classes,
Go can use interfaces and per-record state, and Rust can use field definitions
and bound traits. Storage tables, session formats or migration ledgers acquire
a cross-edition compatibility promise only after explicit specifications and
tests in both directions.

### First worked contract

Use a password field as the first small shared scenario. It exercises the db3
model design through validation, a save, a reload and public serialization.
The contract ID is proposed as `db.password-field`.

| Scenario | Expected observation |
| --- | --- |
| Assign a valid synthetic password | The field accepts it. Ordinary reads return null and public JSON omits the field. |
| Save and reload the record | Stored data is a verifiable hash. The dedicated verification API accepts the correct password and rejects a different one. Reloading keeps public JSON free of the secret. |
| Assign an invalid password | Validation reports the field and a stable reason without including the submitted value. |
| Fail a later write | The committed credential stays valid, the replacement is uncommitted, and a retry can complete the write. |

Use the same scenario inputs and observations in every runner. Compare hashing
and verification properties so random salts are free to differ. The existing
focused tests passed in TypeScript (one case) and Rust (two cases). They cover
field-level behaviour. The shared scenario will exercise the same guarantees
through saved and reloaded records in disposable MariaDB databases. A companion
avatar example can teach how a field stores a media ULID and projects a URL
according to the app's media policy.

## How changes stay in sync

1. **Change the contract first.** The service owner reviews the observable
	change, including defaults, errors, migrations and compatibility for existing
	apps. The same change adds or updates fixtures and identifies the guide and
	example it affects. An edition can propose a new common contract.
2. **Run one suite through three public entry points.** A runner in each repo
	boots the real framework and maps calls or HTTP responses to the shared
	observations. Exercise success, rejection, interruption, retry and persisted
	state where relevant. Use real disposable dependencies, deterministic test
	inputs and simulated external providers. Keep edition-specific unit tests
	with the implementation.
3. **Pin what was tested.** Version the contract bundle independently of npm,
	Go module and crate releases. Pin its version and digest in each edition.
	Candidate CI can run all three source revisions against the same proposed
	bundle. Release CI repeats verification using the actual package or module
	artifact in a generated app outside the source checkout. Each backend builds
	with its native toolchain and the shared Vue client has its own build step.
	When interchange is promised, run producer/consumer tests across editions and
	supported old/new versions.
4. **Gate the shared claim.** Run the claimed scenarios on each edition PR.
	Gate a new common capability on the same contract passing in all three
	editions with matching docs. Publish edition previews independently and mark
	their coverage explicitly. A compatible implementation fix can ship on its
	own. For a breaking shared contract, version the changed interface and require
	an upgrade path and compatibility tests before promoting it.

Generate coverage from the releases' pinned manifests and passing case IDs.
For each edition and release, give a capability the status Verified, Preview or
Unavailable, with its contract version where applicable. Verified requires the
published artifact to pass all required scenarios with matching documentation.
Preview signals a usable capability with explicitly limited coverage or stability.
Show a separate interoperability claim for each certified format. The
documentation and release notes use those records as their source of support
status.

## One documentation site

Extend the existing `/framework` site with language and release selectors.
Keep current TypeScript URLs working. Give versioned guides addresses such as
`/framework/docs/rust/<release>/queue-lifecycle`, with the same article and
section IDs across editions. Switching language takes readers to the equivalent
section when available and explains coverage gaps on the same topic. Preserve
the selected language and release through navigation, search and Markdown feeds.

| Shared section | What a complete edition documents |
| --- | --- |
| Start | Supported toolchains, installation, scaffold, project anatomy, configuration, first request and first test. |
| Guides | Build the same reference app, then test, deploy, operate and upgrade it. Cover login, owned records, private uploads, background work and live updates as they become available. |
| Services | App and lifecycle, HTTP, auth and security, validation and errors, records and migrations, serialization, queue and scheduler, cache, storage and media, events and WebSockets, mail and notifications, SSR, logging and health. |
| AI | Providers, tools, agents, conversations, flows and background runs, with setup, testing and failure handling for supported features. |
| Cookbook and examples | Complete runnable recipes, including private files, job retries, resumable work, safe migrations and troubleshooting. |
| API | Public imports, types, options and defaults, CLI flags and exit codes, error and wire references, compatibility, release notes and upgrade guides. Link to each edition's native API reference. |
| Shared tools | Cloud, Studio and Dock guides, with edition-specific setup or availability where relevant. |

Keep the common explanation, page order, terminology and contract references
with the documentation registry. Pull installation commands, runnable examples
and API references from the matching release in each edition. Every feature
guide covers prerequisites, a complete example, expected results, failure
behaviour, supported adapters, tests and operational notes where applicable.
Build the published Markdown and agent instructions from the same versioned
sources so a coding agent can follow the docs for the installed edition.

The documentation build checks required sections and links, renders all
supported language/release combinations, and verifies that the shown examples
were compiled and run against the matching package. Treat missing documentation
for a claimed capability as a release failure. Include the same doc and test
requirements in the starter's contribution and agent instructions.

## Delivery order

1. **Prove the method.** Agree on the first contract bundle and docs index. Ship
	the password-field scenario and a host lifecycle scenario through TypeScript
	and Rust. Create the Go starter against those same cases and wire the three
	results into CI.
2. **Ship the preview workflow.** Use a small private-notes starter across all
	three editions. Define the shared HTTP and client behaviour for sign-in, an
	owned record, a queued job and an observable result. Prove setup, migrations,
	build, tests and shutdown from clean installs. Publish the full guides and
	API reference covering the preview's actual surface. Rust can preview first
	with edition-specific coverage while Go catches up.
3. **Verify the Cloud path.** Build Go and Rust with per-edition Dockerfiles and
	the existing `db3.app.json` process profile. Cloud already accepts explicit
	process commands. Its release migration job currently runs `npm run`, so add a
	native command path with compatibility for existing script profiles before
	claiming first-class native deployment. Verify staging migration, web/worker
	startup, health, a queued job, a second release and rollback. Trace agent
	discovery and Studio toolchain support before promising them for native apps.
	[Build planner](https://github.com/db3ai/db3.ai/blob/main/apps/deployments/server/sources.ts) ·
	[Process profile](https://github.com/db3ai/db3.ai/blob/main/apps/deployments/server/profile.ts) ·
	[Migration job](https://github.com/db3ai/db3.ai/blob/main/apps/deployments/agent/render.mjs)
4. **Expand the supported surface.** Extend the shared suite and docs in
	dependency order across scheduling, storage/media, real-time, notifications,
	SSR, AI and flows. Compare coverage and close gaps before describing the
	editions as fully equivalent. Publish packages and version-matched docs
	together once the release gates pass.
