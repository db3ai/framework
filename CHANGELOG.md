# Changelog

Notable changes to the public DB3 framework packages will be recorded here.
Pure, App and Create use one lockstep version and one release entry.

## [Unreleased]

- App billing: owners can pay in any number of currencies. `db3/billing.json` keeps one main
	`currency` that every amount is written in, and adds `currencies` (`{ gbp: { rate, countries } }`);
	prices, packs and `platformFee` may set hand-picked `amounts` per currency, otherwise they
	convert at the rate. `billing.setCurrency`, `billing.currencyForCountry`, and `amountIn`,
	`convertAmount`, `currencyDigits`, `currencyForCountry` helpers. `summary` gains `currency`
	and `currencyLocked`; the currency locks at the first charge or checkout sent to the
	provider (`BillingCurrencyLockedError`). `usageInvoiceLines(config, currency, period, spans, uses)`
	takes the currency (breaking). `checkSpend(ownerId, { price, replaces })` counts a price key in the
	owner's currency; a number is still a main-currency amount. New `billing_accounts` columns `currency` and `currency_locked_at`.

## [0.2.0] - 2026-12-26

- Create generates a Notes starter with passkeys, recovery, file workspaces,
  background jobs and AI examples. Apply migrations to a fresh database.
- Cross-edition acceptance covers requests, data, realtime, workflows,
  Cloud, AI and authentication with checks for source and packaged applications.
- Retrying a managed upload after a lost response recovers the saved file.
  Rejected uploads return the HTTP error even if the body is still arriving.
- For long-running coding tasks, scope each tool set to one turn. Limit captured
  output locally while preserving the provider's requested output limit.
- Keep the 0.1.2 Redis job format. Drain older queues before switching prefixes.


- App AI: `app().ai.conversations.interrupt({ conversationId })` has a running turn read its
	waiting steering now instead of at its next model call. The turn stops its model call and
	tools, keeps saved work, settles usage and ends with `run.error` code `agent_interrupted`;
	the unread messages start the next turn at once. `onSteered(messages, how)` now also reports
	messages that became the next turn (`how` is `read` or `followup`).
- Console: `AiPrompt` formats Markdown as people type, using getdom's Markdown composer:
	bullets, numbered lists, `[ ] ` tick boxes, `> ` quotes, bold and code. Its `v-model` is
	Markdown. Show sent messages with `MarkdownView` so they read as typed.
- App billing: a plan marked `"upfront": true` in `db3/billing.json` (off by default) has its
	first month paid up front: `billing.planCheckoutUrl({ ownerId, plan, ... })` takes it in one hosted checkout that saves the card and accepts promotion codes (a 100% code
	takes no card). When paid, the plan starts with its credits at once and its price billed from
	a month later. `billing.onPlanStarted(listener)` runs code when that happens; a listener that
	throws fails the webhook so it is sent again. `setPlan` takes `billFrom`. `BillingProvider`
	gains `planCheckoutUrl`, and `checkout.paid`'s purchase is a pack or `{ plan }`.
- App billing: `billing.packCheckoutUrl({ ownerId, bucket, pack, ... })` asks a new owner to pay
	up front: one hosted checkout buys a credit pack and saves the card, with promotion codes.
	The provider reports it as `checkout.paid`; the pack is recorded and granted then, and a
	coupon's `db3_credits` metadata adds credits on top. `BillingProvider` gains
	`packCheckoutUrl`; the Stripe provider uses Checkout in payment mode with an invoice.
- Notifications (breaking): channels work like Laravel's. Every channel but the in-app
	inbox is a driver (`route`, `render`, `send`; `route(user)` returns the address like
	Laravel's `routeNotificationFor`); `mail` and `push` are built in and apps
	add their own with `app().notifications.extend(name, driver)`, such as Slack or SMS.
	App options or config choose channels: `notifications.channels` and per-type
	`notifications.types`. A channel goes out only when it reaches the user (mail needs an
	address, push a saved device). Held sends wait on the in-app item for any channel.
	Each channel has a message class like Laravel's: `toMail()` returns `MailMessage` and
	`toPush()` returns `PushMessage` (both from `@db3.ai/app/notifications`); app channels
	implement `ChannelMessage`. Drivers get `render(notification, user, context)` and an
	optional `store(message)`. New `notifications` table (`NotificationRecord`): one row per
	channel sent, the in-app item included, with address, content as the driver stores it,
	status, provider id and error; `notifications.withoutContent` lists types that keep none.
	Read it with `NotificationRecord.where()`; send one message with
	`NotificationRecord.compose({ user, type, message }).send()`; prune with
	`pruneNotifications(days)`. It is also the claim for held sends;
	`in_app_messages.pushed_at` and `mailed_at` are removed. A push sent with an in-app item
	is tagged with its subject, and `closePushNotifications()` in `@db3.ai/app/push/client`
	closes it when the item is read in the app. `send()` returns `{ userId, inApp, channels }`.
	`NotificationFollowUp` is `{ notificationId, message }`. `ai.streaming.attention.channels`
	is removed: use `notifications.types['ai.conversation']`.
- App routes: `AppRouteError` takes `{ code }`, sent beside the message (`{ message, code }`),
	so a client can answer a reason such as `billing_required` the same way on every screen.
- App billing: credits move to `app().billing.credits` (`CreditsService`): wallets inside an owner
	(optional `wallet`, such as `website:42`), grants that may expire and are spent
	soonest-expiring first, monthly use-or-lose allowances added on first touch in each period
	(`setAllowance`, `pauseAllowance`, `resumeAllowance`; calendar months or an `anchor`),
	`hold`/`release` for running work, `refund` back to the grants that paid, and owed credits
	taken from the next grant. Plans (`plans` in `db3/billing.json`, `billing.setPlan`): one
	monthly price plus monthly credits. Removed `creditBalance`, `creditsAvailable`,
	`spendCredits`, `settleCredits`, `creditsForCost`, `creditUsage`, `buyCredits`,
	`setAutoTopUp` and `autoTopUp` from `app().billing` (use `credits.balance`, `canStart`,
	`spend`, `settle`, `forCost`, `usage`, `buy`, `setAutoTopUp`, `autoTopUps`).
	`billing_credit_entries` is replaced by `billing_credit_grants`, `billing_credit_spends`,
	`billing_credit_allowances` and `billing_credit_holds`; `billing_accounts` gains `plan` and
	`auto_top_up` becomes a list; `billing_charges` gains `wallet`. Apps need a migration that
	moves existing balances.
- App AI: `ai.credits.wallet` maps a scope to the owner and wallet that pay; agent runs hold
	their cost so far plus the next call's worst case before every provider call, and
	`ai.credits.maxPerRun` caps one run. A refused hold ends the run with a
	`credits_exhausted` error event. A provider budget now passes file uploads and other
	non-JSON calls straight through instead of refusing them.

- AI: agent skills in the open Agent Skills format (`SKILL.md` folders). Override
	`Agent.skills()` to list skills in an agent's instructions by description; agents without
	a shell read them with the new `skill_open` tool. `installSkills()` copies skills read-only
	into a coding workspace through its `run` (once per version), `workspaceSkills()` finds an
	app's own `.agents/skills/`, and `mergeSkills()`, `parseSkill()` and `skillFromFiles()`
	combine and check them. `builtInSkills()` ships 13 skills: db3 Cloud, the framework, app
	features, design basics, design direction, landing pages, dashboards, forms, charts and
	four design systems (plain CSS, Tailwind, DOM Studio, shadcn-vue). Source in
	`packages/app/skills/`, bundled by `npm run skills:build`.
- AI: coding agents can look at images. `codingTools()` adds `view_image`, which scales an
	image to fit 2048px and shows it to the model as WebP in that turn; the saved result is a
	JSON note, so history never carries image data. `CodingWorkspace` gains
	`readImage(path, maxBytes)` (relative or absolute path), which `readImageThroughShell()`
	implements with the workspace's own `run`. `CODING_AGENT_INSTRUCTIONS` adds a
	"Visual work" section: screenshot desktop and phone, review, fix, look again.
- Docs: new "Show files in the browser" guide publishes the console package (`FilePreview`,
	the viewer registry and `registerFileViewer`, diagram zoom, `StorageBrowser`, view links with version chat details) on the framework site;
	AI guides gain "Give an agent your app's routes" (`appAgentTools`) and "Charge agent runs to
	billing credits" with code samples; the Cookbook credits recipe links the shipped guide.
- Console: `FilePreview` picks a viewer per file from a registry: one viewer file per type
	in `views/file/viewers/`, matched by file name or pattern, extension, media type, then
	`test`. Apps add their own with `registerFileViewer` (for example `db3.app.json`).
	New viewers: Word (`.docx`, drawn as pages) and Excel (`.xlsx`, a table per sheet), both
	read inside a sandbox frame with no origin (`SandboxFrame`, `serveSandbox`, frame scripts
	bundled by `npm run build:frames`), and PDF in the browser's own viewer. Removed
	`useFilePreview` and `fileRenderer` (use `fileViewer`, `useFileRead`, `readText`,
	`readBytes`). New dependencies `docx-preview` and `read-excel-file`, loaded only inside
	their frames.
- App: web push (`app().push`, `@db3.ai/app/push`): devices saved in `push_subscriptions`
	(`PushSubscriptionRecord`), RFC 8291 encryption, VAPID signing with a key derived from the
	security key (`app().security.derive()`), push-service host allowlist, gone devices removed;
	`pushServiceWorkerSource` and browser helpers in `@db3.ai/app/push/client`.
- App: notifications gain a `push` channel (`toPush()`), `subject()`, `important()` and
	`holdUntilUnread()`: push or email waits as a `NotificationFollowUpJob` and goes only if the
	in-app item is still unread, claimed once per channel on the item so retries send only what is
	missing. Each user's level (`everything`, `important`, `inApp`) lives in
	`notification_preferences` (`NotificationPreference`; `notifications.level()/setLevel()`).
	The `Notifications` constructor takes a services object; deliveries report `push`.
- App: in-app items carry an optional `subject` column, `pushed_at`/`mailed_at` claims and message
	`context` labels; `readSubject()`, `readAll()`, `isUnread()`, `claimFollowUp()`/`releaseFollowUp()`
	and the `unread` inbox view. Add the columns with a migration.
- App: AI attention notifies the person who asked (`Agent.requesterId()`, saved as the root
	request's `metadata.requestedBy`) through `ai.streaming.attention` and
	`AiConversationNotification`; agents get a `notify_user` tool (note, needs input, normal or
	urgent). Removed per-conversation `readBy`, `conversations.markRead()` and
	`streaming.onAttentionChanged`; snapshot attention is `{ id, kind, urgency, note }` and unread
	lives in the in-app inbox. `requestAttention()` takes `recipients`.

- App: the scheduler retries queueing a schedule's next run (5 s doubling to 5 min) when the
	database, queue or app gate refuses it, and takes over a due minute whose row never
	reached the queue. `db3 queue:work` with an empty `DB3_QUEUES` stops with an error
	instead of taking `default`.
- App: each scheduled run records its timing in words in a new nullable
	`scheduled_occurrences.timing` column (`describeScheduleTiming()`, also on
	`ScheduledTaskDefinition.timing`), so tools can list an app's schedules from its
	database. `scheduler:list` prints the timing instead of the raw frequency and timezone.
- App: schedules run as delayed queue jobs; there is no scheduler process. The first
	worker a process starts calls `app().scheduler.keep()`, which queues each schedule's
	next run (one per schedule and minute, however many processes do it); each run queues
	the next as it starts, and a late run is followed by the next one from now, not by
	every missed minute. Removed `SchedulerWorker`, `SchedulerCheckpointRecord`
	(`scheduler_checkpoints`), `runDue()`, inline `call()` schedules (flow schedule
	triggers queue a `flow.start` job), `runSchedulerConsole` and the `scheduler` /
	`scheduler:work` commands. `scheduler:run <name>` queues one run now
	(`scheduler.runNow()`).
- App: changing an app cancels its waiting scheduled runs (`scheduler.cancelWaiting()`)
	before the outstanding-jobs check, and queues them again if the change is refused;
	an upgrade keeps those of jobs it still declares. `queue.cancel(id)` removes a job no
	worker has claimed yet, on the database and Redis drivers.
- App: `queue.startWorker()` without a selection takes the queues in `DB3_QUEUES`
	(Cloud sets it from a process's `queues` in db3.app.json), or every queue, so one
	app process runs requests, jobs and schedules by default; `DB3_QUEUES=""` or
	`startWorker(null)` starts none. `db3 queue` reads `DB3_QUEUES` too. The Starter
	runs as one process.
- App: upload routes. An app route with `upload` (`types`, `maxBytes`, `library`)
	takes one file as an `application/octet-stream` body and streams it into media
	through the new `app.media.storeUpload()`, which checks the extension, the first
	bytes, the size and UTF-8 text, and reconstructs images. `MEDIA_UPLOAD_TYPES`,
	`IMAGE_UPLOAD_TYPES` and `DOCUMENT_UPLOAD_TYPES` name the kinds. Other app routes
	refuse an octet-stream body.
- App: agents read documents. `agent.input(message, files)` (was `images`) takes
	PDF, Word, Excel, CSV, TSV, Markdown and text as well as images; documents are
	uploaded to OpenAI once, streamed, and sent by file id. Message metadata,
	steering and `agentConversationTimeline()` use `files` (was `images`); images
	attached before this change are no longer replayed. `read_attached_rows` and
	`app.media.readRows()` read any rows of a CSV, TSV or `.xlsx`.
- Console: `AiPrompt` binds `v-model:files` (was `v-model:images`) and accepts every
	kind an agent reads by default.
- App: an agent's earlier-conversation window no longer starts with a tool result
	whose call was cut off. Long tool-heavy conversations failed with OpenAI's
	"No tool call found for function call output" on the next message.
- App: agent runs can spend billing credits. `ai.credits: { bucket }` checks
	`billing.creditsAvailable(scope, bucket)` before a top-level run starts (throwing
	`BillingCreditsExhaustedError`) and settles the run's provider cost as credits when it
	completes, fails or is stopped, under the agent's `creditSource()`. Billing adds
	`creditsAvailable` and `settleCredits` (spends only the difference for a growing total).
- App: the two levels are named main app (`App`, `app()`) and sub app (`apps/<id>`):
	`AppService` is now `SubApp` (reaching the main app as `this.app`, was `this.host`),
	and `defineApp`, `AppManifest`, `AppDefinition(s)`, `AppServices`, `AppStartContext`,
	`AppDescription`, `DiscoveredApp`, `AppInstallation` and `AppAction` take the `SubApp` name.
- App: plugins. A manifest `plugin` block (`scope`, `default`) makes a sub app something
	each organization or hosted app activates and deactivates. `app().apps.plugins`
	(`isActive`, `list`, `activate`, `deactivate`, `allows`, `parent`, `check`) keeps the
	state in `db3_plugin_activations`, runs `activating`/`activated`/`deactivated`, dispatches
	`PluginChanged`, and route and MCP calls answer only where the plugin is active.
- App: `db3 build:server` compiles server entries and local sub apps to plain
	JavaScript in `dist-server/`, so production starts with `node` instead of `tsx`
	(the Starter becomes healthy in about half the time). Create: the Starter's
	`build` runs it and `start`, `queue` and `scheduler` run the output.
- Create: new apps include `db3.app.json`, an app profile naming their processes,
	build script, database and environment variable names; Dock reads it to set
	up a project's processes.
- App: AI provider requests now fail only when stuck. `ai.timeoutMs` (4 minutes by
	default) resets when the response starts and on every chunk, replacing the fixed
	60 second and Flex limits and the agent `requestTimeoutMs` setting. Reaching it
	reports `ai_provider_inactivity_timeout` and logs `ai-provider:timeout`.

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
