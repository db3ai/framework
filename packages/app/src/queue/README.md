# Queue

## Shared console commands

Run `db3 queue` to start a worker (`queue:work` is the explicit form), or use
`db3 queue --once` for one available delivery. Framework commands also include
`queue:dispatch`, `queue:failed`, `queue:retry` and `queue:make-job`. Run a command with `--help`
for its declared options. Configure named `queue.workers` pools and operational
`prepareApp` in `server/cli.config.ts`; the [CLI](../cli/README.md) owns argument
validation, signal handling and one application lifetime. `createQueueCommands`
is exported by `@db3.ai/app/queue/commands` for embedded runners.

`queue:failed --limit=25` lists recent failures as JSON with the failure ID,
queue, job name, attempt limit, terminal time and a short diagnostic.
`Queue.failedJobs(25)` reads full records for authorized callers. A legacy
console can keep an explicit app-owned `queue:failed` handler.

Set `--name` or `QUEUE_WORKER_NAME` to label the continuous process and its
worker records. `--interval` overrides `QUEUE_WORKER_INTERVAL_MS` and the
pool's `intervalMs`. Set `stagger: true` in a named pool to spread the first
claim in each slot across that interval. `--once` checks immediately.

The copyable [createReportCli.ts](./examples/createReportCli.ts) composes real queue commands,
a `reports` pool and an application-owned seed action using `Cli`. With migrated
queue tables and local report storage, run it with `report:seed`, then
`queue:dispatch reports.write.v1 '{"reportId":"weekly-v1"}' --queue=reports`,
then `queue --pool=reports --once`. Its companion test exercises the same source
against disposable SQL and real storage.

The existing `runQueueConsole` remains available for applications migrating their
entry points. Embedded adapters can use `runQueueCommand` with validated input,
`signal` for awaited cooperative worker shutdown, and `closeApp: false` when an
outer runner owns cleanup. Legacy invocations retain their existing lifecycle.

The framework's `db3 queue:make-job NameJob` command is registered in
`queue/commands/index.ts`; its `makeJob.ts` action calls `createJob()`.
Command parsing, help and process
lifecycle are shared by the [framework CLI](../cli/README.md).

The installed-package chain/batch lab is
[runQueueWorkflows.ts](./examples/runQueueWorkflows.ts). Copy the shipped Queue
examples and run `npx tsx examples/runQueueWorkflows.ts` with dedicated SQL test
credentials. It rejects an empty pipeline, processes one chain successor at a
time and two independent batch jobs, then destroys its generated database.
The queued-report guide covers reading and writing report files.

## Provider backpressure lab

The shipped `examples/runBackpressure.ts` uses a real SQL queue and a controlled
provider readiness flag. It defers twice without spending a try, succeeds after
readiness changes and terminates expired work using an application deadline.
The companion `tests/examples/runBackpressure.test.ts` is consumer-copyable.
The zero-second delay is only for deterministic testing; production adapters
must validate provider delays and apply their own deadline/idempotency policy.

Move work out of a request without losing it when that process exits. Queue
persists JSON-safe payloads, restores a fresh job for each attempt and records
success, retry, deferral or terminal failure.

Import application APIs from `@db3.ai/app/queue`. Keep the job and its business
policy in your app. Queue owns dispatch, leases and retry transitions; Storage
owns bytes; your application owns authorization, progress and idempotency.

## Dispatch acknowledgement

```ts
const jobId = await app().queue.dispatch(job, { queue: 'agents' });
```

`dispatch()` returns `Promise<QueueJobId>` for both SQL and Redis. Treat the ID
as opaque: it identifies the delivery in queue lifecycle events and job contexts.
Resolution confirms driver acceptance, not successful execution. Storage durability
depends on the configured backend. Rejection means acceptance could not be confirmed;
a lost acknowledgement can occur after the backend stored the job.

When the ID is unused, still use `await app().queue.dispatch(job)` to confirm
acceptance and propagate infrastructure errors. A deliberate non-awaited dispatch
must attach `.catch(...)` and its owner must keep the process alive until it settles.
Ignoring the Promise neither makes dispatch synchronous nor guarantees acceptance
before an HTTP response or process exit. No extra fire-and-forget overload is needed.

## Run a real report

Start with Node.js 24 and an independent ESM app from
[Installation](https://db3.ai/docs/installation). Before npm publication, install
matching App and Pure tarballs supplied by a maintainer. Add `tsx`,
`typescript`, `@types/node` and `vitest` as development dependencies.

The report lab needs local MariaDB and a dedicated test account that may create
and drop only `db3_app_test_*` databases. Do not use production credentials.
Save test-only settings in the app-root `.env`, exclude it from Git, and unset
`DATABASE_URL` unless it intentionally points at this test server:

```dotenv
DB_CONNECTION=mariadb
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=your_test_user
DB_PASSWORD=your_test_password
DB_DATABASE=db3_app_test
DB_TEST_DATABASE_PREFIX=db3_app_test
```

Copy the shipped examples into your app and run:

```sh
mkdir -p examples
cp -R node_modules/@db3.ai/app/src/queue/examples/. examples/
npx tsx examples/runQueueReports.ts
```

The lab creates an isolated database and local temporary directory. It removes
both in `finally`; killing the process forcibly can leave temporary resources.
It does not touch the starter's notes database or call an AI/email provider.

Read these actual example sources:

- [WriteReportJob.ts](./examples/WriteReportJob.ts): validate a stable revision
	identifier and replace its output instead of appending duplicate content.
- [runQueueReports.ts](./examples/runQueueReports.ts): close the producer, restore
	SQL-backed work in a fresh App, repair a missing source and replay a failure.
- [queue-reports.json](./examples/outputs/queue-reports.json): asserted output.
- [reportConsole.ts](./examples/reportConsole.ts): application-owned CLI adapter.

Expected result:

```json
{
	"wrongQueueIdle": true,
	"firstAttempt": "released",
	"finalAttempt": "failed",
	"replayLinked": true,
	"repeated": "succeeded",
	"text": "Report: Three notes ready\n",
	"reportFiles": 1,
	"remainingJobs": 0,
	"retainedFailures": 1
}
```

The missing source deliberately fails twice. The lab fixes the cause, replays
the failed record and drains a polling worker. The original failure remains for
audit. Another dispatch replaces the same report, leaving one output.
Zero-second backoff is used only to keep the test deterministic.

## Run it in the starter

The disposable lab uses `Database.install()`. Your app must use migrations.

In the Notes + AI starter, add `QueuedJob` and `FailedJob` from
`@db3.ai/app/queue` to the existing `models` array in
`server/database/models.ts`, retaining every current model:

```sh
npm run db:make:migration -- add_queue_tables
# Review the generated migration before applying it.
npm run db:migrate
npm run db:check
```

Now use your development app's database settings, not the test-only lab
configuration. The copied console adapter loads `.env`, registers
`WriteReportJob` and uses the database driver. Its local storage root is
`data/queue-reports`, or the absolute `REPORT_STORAGE_ROOT` you supply.
Exclude `data/` from Git. Producer and worker must share that storage.

```sh
npx tsx examples/reportConsole.ts report:seed
npx tsx examples/reportConsole.ts queue:dispatch reports.write.v1 '{"reportId":"weekly-v1"}' --queue=reports --tries=2
npx tsx examples/reportConsole.ts queue:work --queue=reports --once
npx tsx examples/reportConsole.ts queue:failed
```

Expect a dispatch ID, a successful processing line, and
`data/queue-reports/reports/weekly-v1.txt` containing
`Report: Three notes ready`. The example seeds fixed input and uses its own
`queue:failed` summary.

For a continuous worker, use a separate terminal:

```sh
npx tsx examples/reportConsole.ts queue:work --queue=reports --max-jobs=1
```

Ctrl-C finishes the active job before closing the App. To replay a repaired
terminal failure, use its failed-record ID, not its original active-job ID:

```sh
npx tsx examples/reportConsole.ts queue:retry 123 --queue=reports
```

Replace `123` with a real ID from `queue:failed`. Repeated replay calls each
create another job; replay is not deduplicated. In your own app, reuse the same
bootstrap/configuration for the HTTP process and worker without starting an HTTP
listener in the worker. These are adapter command names, not global executables.

## Design the payload

Extend `QueueableJob`, validate constructor data and implement `handle()`.
The inherited `toJSON()` and `fromJSON()` cover normal JSON data. Set an explicit
stable `jobName`, such as `reports.write.v1`; class names otherwise become
durable names. Keep old names/payload versions supported while stored work can
still reference them.

Store immutable identities or versioned inputs, not open connections, request
objects, API keys or large file bodies. Load current application data in the
handler and recheck permission/state if access can be revoked after dispatch.

Dispatching a constructed job auto-registers its class in that process only.
Every separate worker must call `registerJob()` for all reachable jobs or supply
a `jobResolver`. `registerHandler()` is available for a stable named function
handler; it does not supply class constructor validation automatically.

## Queue names, timing and capacity

A `reports` worker only claims `reports` jobs. `delaySeconds` sets earliest
availability, not a guaranteed execution time. `workNextJob()` processes at most
one available job and returns `null` when idle. Its statuses are `succeeded`,
`released`, `deferred`, `failed` and `lease_lost`.
`processNextJob()` returns whether any job was processed, not whether it succeeded.

`queue.cancel(id)` removes a job no worker has claimed yet, such as a delayed one,
and returns false when it is running or gone.

`startWorker()` starts a claim/wait loop. `workerEnabled: false` or
`QUEUE_WORKER=false` disables it unless forced. `maxJobsPerTick` bounds sequential
work per tick; it is not concurrency. Set selection `concurrency` for bounded asynchronous slots within one process,
or use more supervised worker processes for process isolation. SQL polling defaults
to 1000 ms and valid intervals are clamped to at least 100 ms; Redis blocks for
notifications or scheduling deadlines. `queue:work --once` checks once and exits, even if delayed work exists.

### Share worker capacity

Jobs still target one queue. Workers can consume several exact names or all
names in their database/Redis namespace:

```ts
const general = app.queue.startWorker({
	queues: '*',
	excludeQueues: ['articles', 'article-images'],
});
const shared = app.queue.startWorker({ queues: '*' });
// Fixed selection: { queues: ['default', 'articles'] }.
// At shutdown:
await Promise.all([general?.stopAndDrain(), shared?.stopAndDrain()]);
```

Exclusions win before claiming. Names are exact, without patterns; duplicates
are removed. Empty names/arrays and fully excluded explicit selections fail.
Omitting the selection takes the queues this process is given in `DB3_QUEUES` (Cloud
sets it from the process's `queues` in db3.app.json; a comma list or `*`), or every
queue when it is unset, so one app process runs all jobs and schedules by default.
`DB3_QUEUES=""` starts no worker, for a process whose jobs run elsewhere, and so does
`startWorker(null)`. Starting the first worker in a process also keeps the app's
schedules queued ([Scheduler](../scheduler/README.md)). Each execution slot runs one
job at a time, rotates after a claim and skips unavailable queues. Round-robin
shares claim opportunities, not processing time; running jobs are not preempted.

Wildcard discovery refreshes before each claim/poll and includes delayed and
reserved queues. Claims still enforce availability and lease ownership.
Database and Redis support discovery; custom drivers need `queueNames()`.
Redis uses SCAN over existing queue keys. Prefer explicit names on large shared
keyspaces. Newly introduced queues automatically become eligible for `'*'`.

```sh
node --import tsx server/console.ts queue:work --queues=default,articles
node --import tsx server/console.ts queue:work --queues='*' --exclude-queues=articles,article-images
```

Pass selections in `runQueueConsole({ app, workers: { general: selection } })`
and use `--pool=general`, without queue flags. `--once` applies the same rules
and closes the app on success/failure. Existing `--queue=reports` still works.
`--pool=articles,images,health` runs several pools in one process, each with its
own slots, interval and admission, so a small deployment needs one worker process
instead of one per pool. `--once` takes a single pool.
For timer-free processing, use `new QueueWorker(app.queue, selection).workOnce()`;
concurrent calls on one worker fail. See the disposable SQL
[selection lab](examples/runQueueSelection.ts).

Routing changes affect new jobs only: retain consumers for old names during
rollout/rollback. Monitor each workload queue independently of general health.

## Retries and repair

`QueueTerminalError` stops immediately regardless of remaining tries, retaining the failed job and invoking final-failure hooks. Use it when ordinary retries cannot repair the cause.

Ordinary errors consume attempts. Dispatch defaults are three attempts,
exponential backoff starting at 15 seconds, capped at 3600 seconds, with jitter
off unless changed in queue options/environment. The supported strategies are
`linear` and `exponential`. For constant delay set `initialSeconds` and
`maxSeconds` equal; there is no `fixed` strategy.

[manageReportRetries.ts](./examples/manageReportRetries.ts) shows bounded backoff,
provider backpressure and replay. `retryUntilSeconds` bounds scheduling another
ordinary retry; it is not an execution deadline and does not abort a running job.
Throw `QueueRetryLaterError` only for deliberate backpressure. It restores the
attempt and bypasses the ordinary retry window, so the app must own a separate
deadline to prevent immortal work.

`failedJobs(limit)` reads recent failures. `retryFailed(id, options)` creates a
new UUID linked by `payload.retryOf` and preserves the old failure. Repair the
cause and check that the operation is still authorized before replaying. The
replacement receives a fresh retry policy/window; the original deadline is not
a continuing replay cutoff.

`onRetry()` runs after release, `onFinalFailure()` after persisted failure.
Deliberate deferrals call neither. Hook/listener errors go to
`onLifecycleError` and cannot reverse the transition. Use durable application
state for important recovery, not a hook that must never fail.

## Leases are not exactly-once execution

Database and Redis drivers renew reservations during execution, approximately
every third of `retryAfterSeconds` (at least one second). They check ownership
again before the outcome transition. Mutations are fenced by job ID and attempt.

A crash, blocked event loop or lost connection can let another worker claim
the job after expiry. `lease_lost` means this worker cannot safely commit the
queue outcome; the handler may already have performed external work.
`retryAfterSeconds` is a lease duration, not a timeout or cancellation API.

Make side effects idempotent. The report example replaces one stable output for
immutable input, but that is not an atomic file/database transaction. Email and
payments need application/provider idempotency. Avoid a non-transactional
"already done" read followed by an unprotected write.

## Chains and batches

[dispatchReportWorkflows.ts](./examples/dispatchReportWorkflows.ts) demonstrates
`chain()` for ordered work and `batch()` for independent jobs. Register every
job that can appear in a chain, not just its first class.

A chain persists the first job with its remaining steps. The Redis driver
completes the parent and publishes one same-queue successor in a single
lease-checked operation. Drivers without this operation dispatch the next step
before deleting the predecessor. A crash between those writes can duplicate
the successor. Make every step idempotent.

Successors inherit queue, maximum attempts and backoff. They do not inherit the
root's origin, initial delay or ordinary retry deadline. A terminal failure
stops advancement. Replaying its stored failure can resume the remaining chain.

A batch dispatches sequentially and returns IDs; it is not an all-or-nothing
transaction or a tracked batch record. Earlier dispatches remain if a later one
fails. There are no built-in batch counters, cancellation or completion callbacks.

## Transactions and dispatch

For driver-independent behaviour, commit application records before dispatch.
The SQL driver can join an explicit ActiveRecord scope (see below), but Redis
cannot join a SQL transaction. Do not rely on rollback to remove a broker job
or assume its worker cannot see an uncommitted dispatch.

That still leaves a crash window between commit and dispatch. For work that
must not be missed, write an application outbox in the same transaction and
publish it with idempotency and reconciliation. No built-in `afterCommit()` or
transactional outbox contract exists yet.

## Sharing Redis with Go and Rust

TypeScript App 0.1.2 supports ordinary jobs from Go and Rust v0.1.0. TypeScript
App 0.1.1 cannot read native deliveries. Give the upgraded workers a fresh
prefix and drain the old backlog separately. For an in-place upgrade, stop
every old reader and writer first. The new reader accepts legacy ready,
delayed and expired jobs and respects outstanding reservations.

Configure the same Redis database, prefix, queue name, stable job name and JSON
schema in every language. All eligible workers must implement the handler.
Keep the job ID opaque and pass the original claimed job back to the driver.
An expired lease cannot complete, fail, renew or release a later attempt.
Use an application idempotency key for external effects. See the
[worker matrix and migration guide](https://github.com/db3ai/framework/blob/framework-v0.1.2/contracts/README.md#shared-redis-queue).

## Drivers and shutdown

The database driver needs migrated `QueuedJob` and `FailedJob` tables.
Redis stores jobs, ready/delayed/reserved state and failures under a configurable
prefix. Choosing Redis does not migrate queued SQL work.

The Redis driver keeps the original payload separate from mutable claims.
Complete or renew the exact job returned by the driver that claimed it.
A reservation has a unique token even when a deferral refunds the attempt,
and Redis time determines when it expires. When upgrading an existing
prefix, drain older workers and upgrade queue operators before starting
the new workers. Pending jobs and expired reservations can be read from
the previous TypeScript layout.

For Redis, configure a dedicated app/environment prefix and an appropriate
persistence, eviction and authentication/TLS policy. A prefix is not access
control. Retain the concrete driver you inject:

```ts
import { RedisQueueDriver } from '@db3.ai/app/queue';
import { App } from '@db3.ai/app/server';

const driver = new RedisQueueDriver({
	url: process.env.QUEUE_REDIS_URL,
	keyPrefix: 'my-app:development:queue',
});
const application = new App({ queue: { driver, queue: 'reports' } });
```

Use `queue.startWorker({ queues: ['reports'], concurrency: 2 })` to serve a
bounded pool. Redis waits on a stream for pushes and uses the next stored
deadline for delayed and expired work. A handler can call
`driver.retainResult(job, result, 600_000)` with a JSON value up to 256 KiB.
The successful completion for that same reservation stores the receipt.
Pass a fourth argument for a bounded callback after the result commits. A
callback failure leaves the successful receipt available.
Use `driver.inspect(id)` to distinguish pending work from a retained result.
Authorize receipt access using the returned job envelope. Use a domain record
when an outcome needs a longer lifetime or must commit alongside a SQL write.

Stop and drain workers before calling `await application.close()`. The app
closes drivers it creates from queue settings. When supplying a driver instance,
set `queue.ownsDriver` to transfer shutdown to the app, or close a shared driver
when its final owner has finished.

`stop()` cancels idle waiting and prevents further claims; `stopAndDrain()`
waits for the current handler and loop to finish. Neither aborts a handler. Give supervisors enough
shutdown grace time and restart workers after code changes.

## Progress, monitoring and privacy

Use `queue.events.subscribe()` for lifecycle observations; it returns an
unsubscribe function. Listeners are awaited after transitions. Slow listeners
delay the worker; exceptions cannot undo already committed state.

Successful jobs leave active storage. Keep user-visible progress/output
identities on application models. `QueueMonitor` is development telemetry, not
durable history or an accounting ledger. Monitor backlog age, retries, terminal
failures and ambiguous lease losses.

Omit secrets from job data, redact exported telemetry and authorize inspection
and replay.

### Retention

`pruneJobRuns(retention)` expires finished runs by ULID age and deletes their
attempts and events atomically. Waiting, running and blocked runs keep their history.

```ts
await pruneJobRuns({ completedDays: 30, failedDays: 90, jobTypes: { TickJob: 7 } });
```

`completedDays` covers completed and cancelled runs. Override it per job type
with `jobTypes`. Failures use `failedDays`.

## Troubleshooting

- Idle worker: check the exact queue name, availability time and reservation.
- Missing handler: fix registration/deployed job name, then inspect and replay.
- Missing SQL table: apply queue migrations against this process's database.
- Missing file: ensure workers share the same storage and immutable source.
- Hanging shutdown: drain the active tick and close any owned Redis driver.
- `failed` status with exit code zero: finite console commands report outcomes
	in logs; shell success does not guarantee job success.
- Infrastructure failure: `workNextJob()` can reject before returning a result.
	Do not turn an unavailable database into a silent empty queue.

## Test the workflow

The [Queue guide](https://db3.ai/docs/queue-overview#testing) renders the exact
service-owned test. Save it as `tests/queue/runQueueReports.test.ts`, retaining
the example and `outputs/` directory above:

```sh
npx vitest run tests/queue/runQueueReports.test.ts --maxWorkers=1
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --resolveJsonModule --skipLibCheck examples/*.ts
```

It uses real SQL, files and Queue, covering failure/repair/replay, App lifetime,
worker drain, repeated output and invalid identities. Tests fail when SQL is
unavailable rather than skipping this documented path.

For source-repository maintenance:

```sh
npm run test:service --workspace packages/app -- queue --maxWorkers=1
npm run check --workspace packages/app
npm run framework:package:test
```

Older deterministic-driver tests execute the small chain/batch/backpressure
examples. Built-in-driver suites separately exercise SQL/Redis leases and
transitions. Redis tests may skip locally when unavailable; release verification
must set `TEST_REDIS_REQUIRED=1` and supply real infrastructure. A passed SQL
report lab is not proof of Redis operational readiness.

## Reference, coverage and follow-up

The [Queue API reference](https://db3.ai/docs/queue-api) renders freshly emitted
service, job, payload, retry, worker, driver, Redis and console contracts.
Use `@db3.ai/app/queue` imports, not internal declaration paths.

Taught and executed here: SQL persistence, registration, named queues, retries,
terminal history, repair/replay, worker drain, repeatable output and input
validation. Explained with separate tests/reference: leases, Redis, lifecycle
observers, hooks, chains, batches and console adapters.

Not implemented: hard job timeout/cancellation, built-in unique jobs, atomic SQL
chain handoff, first-class tracked batches, retry-all, automatic pruning or a
transactional outbox. Follow-up walkthroughs: shared-storage deployment,
provider-backed AI budgets, idempotent email, and failure-retention operations.

Queue owns its contracts, drivers, examples and tests. It depends on Database,
Logging and App composition; Scheduler and Flows consume its lifecycle.


## Create a job in your app

Run `npx db3 queue:make-job GenerateReportJob` from the app root. It creates
`server/jobs/GenerateReportJob.ts` and refuses to overwrite an existing file.
Replace the template payload and implement `handle()`, then register the job in
the shared application bootstrap before dispatching it. The unimplemented
handler throws so a generated skeleton cannot silently consume real work.

Editor or Studio integrations can use `jobTemplate(name)` to preview the same
source and `createJob({ appDirectory, name })` to create the file. These are
shared framework operations; a Studio screen is not included in this package.

## Atomic application dispatch

The database driver's `push` participates in an explicit `ActiveRecord.withDb`
scope, including one established by `app().db.transaction`. Application records
and queued jobs can therefore commit or roll back together. Outside a scope it
uses its configured database. Redis dispatch is not transactional with SQL.
Dispatch lifecycle events may run before the surrounding transaction commits;
observers must not perform irreversible external work on those events.

## Retained runnable records

Use `RunnableJob` when an operation needs durable progress and history. It is an
ActiveRecord implementing the queue contract; concrete subclasses share
`job_runs`. Register `RunnableJob`, `JobRunAttempt` and `JobRunEvent` with the
application's migration registry, alongside `QueuedJob` and `FailedJob`.

```ts
import { RunnableJob, type QueueableJobContext } from '@db3.ai/app/queue';

/** Retains one organization's progress between delivery attempts. */
class CountItemsJob extends RunnableJob {
	/** Saves a checkpoint after each bounded unit of work. */
	override async handle(_context: QueueableJobContext): Promise<void> {
		this.total = 10;
		for (let index = this.completed ?? 0; index < 10; index++) {
			await this.assertActive();
			await this.checkpoint(run => {
				run.completed = index + 1;
				run.state = { lastItem: index };
			});
		}
		await this.log('All items processed');
	}
}

const run = CountItemsJob.create({ tenantId: organizationId, input: {} });
await app.queue.dispatch(run); // persists before execution, then queues its ID
```

`prepare()` resolves scope before saving. Authorize launches and reads.
Input, tenant and subject are immutable during execution. `save()` writes
under the active lease. Use `checkpoint(callback)` to merge counters or JSON.

Run history keeps outcomes, timestamps and attempts. Retries resume the
checkpoint and lease recovery marks the prior attempt interrupted. Check
ownership with `assertActive()` and make effects idempotent. That check also
observes `cancelRequestedAt`. Use `signal` to cancel requests and
`block(reason)` to record a terminal stop. Each job sets concurrency and
budgets. Limit checkpoints to 1 MB and `log(message, data, level)` events
to 16 KB. Omit secrets and provider bodies and configure history retention.

MariaDB binds the dispatch generation and delivery atomically. A failed
enqueue leaves the saved run available. Use an outbox or reconciliation
to cover a broker's publish gap. Terminal failures are recorded in `job_runs`.

`app.queue.cancel(deliveryId)` removes waiting work and saves its outcome.
Redis keeps a receipt until MariaDB accepts it. Retry the ID after failure.

### Active run context

`RunnableJob.current()` returns the run executing in the current asynchronous
context. Dispatching a retained child automatically records its parent ID and
checks that the parent still owns its execution. Cancellation is checked through
the parent ancestry before further checkpoints and work. Applications own which
job types support operator cancellation and any external-effect cleanup.

A registered retained implementation also handles named dispatches and ordinary
queue producers registered under the same job name. Producers must register the
retained implementation before dispatch. The scheduler accepts either retained
or lightweight queue contracts; it does not poll retained history.

### Live worker presence

The database driver stores each worker's latest snapshot in `jobs_workers` when the
app installs `QueueWorkerRecord` (add it to the model registry beside `QueuedJob` and
generate a migration). db3 Cloud reads that table, with `jobs` and `jobs_failed`, to
show which queues each worker consumes, idle or busy, its current job, jobs processed
and failed, and per-queue waiting, running, delayed and failed counts. Apps without
the table skip it quietly; rows that stop reporting are deleted after a day.

Set `QueueOptions.onWorkerHeartbeat` to also persist or publish `QueueWorkerSnapshot`
records in the application's own monitoring store. Every worker has a unique ID,
host/PID, exact queue selection and exclusions, current job identity, start time
and heartbeat. Polling workers report idle/busy/stopping/stopped transitions and
a heartbeat every ten seconds, including during long jobs. One-shot workers
report a final stopped state. Sink failures do not fail jobs; stale heartbeats
must be treated as unavailable rather than counted as idle capacity.
The sink is optional, coalesces pending updates, and never receives job payloads.
Applications own access control, expiry and retention. Counts across overlapping
queue selections are shared capacity, not additional worker processes.

App queues report listener/hook exceptions and job identity through `app.log`;
`onLifecycleError` overrides this. Standalone queues use stderr. Committed queue
transitions remain unchanged: essential settlement must be idempotent and recoverable.

### Concurrent I/O slots

`queue.startWorker({ queues: ['images'], concurrency: 4 })` starts four independent
execution slots in one Node process. The default is one; integers from 1 to 32 are
accepted. Each slot has its own claims, lease renewal, fairness and presence
record, so queue administration may show several slots with the same PID. Idle
slots share one wait: while the selected queues are empty, the pool checks for
work once per interval rather than once per slot, and each claim wakes another
idle slot straight away so a backlog still fills every slot.
`maxJobsPerTick` remains a sequential per-slot batch limit. Provider rate limits
still apply across all slots. CPU-bound JavaScript still shares the event loop.

`stop()` prevents new claims in every slot; `stopAndDrain()` waits for every active
job. `workOnce()` always executes at most one job and cannot run alongside a
started pool. Configure concurrency in a console worker selection to retain the
same lifecycle behavior with `--pool`; `--once` still processes a single job.

## Pool polling and startup staggering

A `QueueSelection` may set `intervalMs` and `stagger: true` alongside its
queue names and concurrency. Staggering delays the first claim of each execution
slot by an independent random offset below the polling interval. It does not
delay `workOnce()`. Stopping a worker cancels pending startup timers and drains
active work. Explicit worker `intervalMs` or CLI `--interval` overrides the pool
interval. Pool defaults otherwise take precedence over the service interval.
SQL waits for this interval between claim passes. Redis uses blocking reads;
the interval controls startup staggering and backoff after transport errors.
Neither driver checks for more work while its slot is executing a handler.

```ts
queue.startWorker({ queues: ['maintenance'], intervalMs: 5000, stagger: true });
queue.startWorker({ queues: ['interactive'], concurrency: 4, intervalMs: 1000, stagger: true });
```

## Idle waiting

Workers call `Queue.waitForWork(selection, { pollIntervalMs, signal })` between
bounded claim/execution passes. This does not claim a job; `pop()` retains atomic
ownership, retry fencing and lease renewal. `workOnce()` stays non-blocking.

SQL and custom drivers without `QueueDriver.waitForWork()` retain the configured
polling delay. Redis uses a dedicated `XREAD BLOCK` connection per active wait;
dispatch and rescheduling atomically update a bounded wake stream with the job.
A started pool holds one blocking wait for all its idle slots; a notification wakes
one slot, and each claim wakes the next. Notifications are hints: a slot may wake when
another queue changes, and selection/exclusions still apply at claim time.

Redis checks readiness after capturing the stream cursor to close the dispatch
race, and wakes at the earliest delayed-job or expired-lease deadline. Empty
namespaces otherwise wait up to 30 seconds before a recovery check (overridable
with `timeoutMs` for direct waits). Existing producers without wake notifications
are discovered on that recovery check. A blocking wait never occupies the shared
command connection. Shutdown aborts the wait and closes its dedicated socket;
active handlers still drain normally. Transport errors back off by the configured
polling interval. Worker presence and active lease heartbeats remain periodic.

Run `npm test --workspace @db3.ai/app -- src/queue/tests` with disposable SQL test
credentials and `TEST_REDIS_REQUIRED=1` plus a dedicated test Redis instance.
