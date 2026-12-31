# Scheduler

Declare schedules in application code. Each occurrence waits in the queue as a
delayed job. A worker takes it when due.

```ts
schedule.job(DatabaseBackupJob).dailyAt('02:00').timezone('Europe/London');

schedule
	.job(() => new ReportJob(organizationId))
	.name('weekly-organization-report')
	.dailyAt('06:00');
```

A `QueueableJob` class uses its durable job name as the schedule name, so
`.name(...)` is optional. Factories must provide an explicit stable name because
function identity is not durable. Names must be unique within one application.

Use `everyMinute()` or `everyMinutes(n)` (n divides 60, runs on UTC minutes
divisible by n), `hourly()` (minute zero of each UTC hour), or `daily()` and
`dailyAt('HH:mm')`. Minute and hourly schedules are independent of timezone;
daily times use UTC unless `.timezone(...)` selects an IANA timezone.

## Declaring schedules

A sub app declares its schedules in its `schedule(schedule)` hook (usually by
delegating to its `schedule.ts`). Names are prefixed with the app id, and every
scheduled job must be one of the app's declared `jobs`. Host code can declare
schedules directly on `app().scheduler` at boot:

```ts
export function registerSchedule(app: App): void {
	app.scheduler.job(DatabaseBackupJob).dailyAt('02:00').timezone('Europe/London');
}
```

Declare schedules and jobs in every process. Use `onQueue('reports')` to route
new occurrences to an assigned pool. Existing deliveries keep their stored queue.

## How runs are queued

`ScheduledOccurrence` (`scheduled_occurrences`) holds one row per run, unique by
schedule name and minute. That key is the only coordination between processes:

1. When a process starts its first queue worker (`app().queue.startWorker()` or
   `db3 queue`), the app calls `scheduler.keep()`. For each schedule it claims the
   next due minute and dispatches the job delayed until then. Other processes doing
   the same hit the unique key and queue nothing. Schedules declared later, such as
   an app enabled at runtime, are queued as they register.
2. When a worker claims a scheduled job, the run queues the one after it, before
   the job itself runs. A long or failing run never stops the next one.
3. A late run executes when a worker returns. Its successor is the next due time
   after now.

Workers log scheduling failures and retry after five seconds, backing off to
five minutes. A scheduler can reclaim an occurrence left without a delivery
for a minute. The queue driver handles waiting. Idle SQL workers check at
`QUEUE_WORKER_INTERVAL_MS` (one second by default). Redis wakes on pushes
and delayed-job deadlines.

By default, the web process takes every queue and keeps the schedules. Assign
queues to individual processes in `db3.app.json`. Cloud sets `DB3_QUEUES` from
that configuration. Each worker keeps the shared schedules.

## Apps turned off, removed or upgraded

A schedule's next run always waits in the queue. Disabling, uninstalling or rolling
back an app first cancels its waiting runs (their rows are removed, since they
never ran) and then checks for other outstanding jobs. If other work is still
outstanding the change is refused and the cancelled runs are queued again. An
upgrade keeps waiting runs of jobs the new version still declares and cancels
those of jobs it no longer declares. `scheduler.cancelWaiting(jobPrefix, except)`
does the cancelling; a run already claimed by a worker is never cancelled.

## Run history

`ScheduledOccurrence` records the schedule name, its timing in words (such as
`Daily at 05:00 UTC`, from `describeScheduleTiming()`), due minute, job name,
queue ids, attempts, error, next-attempt time and lifecycle timestamps. Each
schedule's waiting row is its next run and its newest finished row is its last
run, which is how db3 Cloud lists an app's schedules without loading its code:

```text
claimed -> queued -> running -> succeeded
                     |       \
                     |        -> retrying -> running
                     \----------> deferred -> running
                     \----------> failed
```

Queue origin metadata correlates the job without adding scheduler fields to the
application's job payload. The scheduler follows queue lifecycle events in every
process that resolves `app().scheduler`, which starting a worker does. Listener
failures are isolated and logged; they cannot change a committed queue outcome.

Terminal occurrences are retained. Replaying a failed scheduled job with
`queue.retryFailed()` creates a new queue identity linked by `retryOf`; it does
not turn the original failed occurrence into a success. Observe the replacement
through queue lifecycle events/results and the application output.

The shipped [replay runner](./examples/runScheduledReplay.ts) and
[repairable job](./examples/RecoverableSummaryJob.ts) demonstrate this boundary:
`npx tsx examples/runScheduledReplay.ts` fails on a missing local source, adds the
source and successfully replays, while preserving the failed occurrence.

## Console

The shared CLI registers:

```text
scheduler:list
scheduler:keep
scheduler:run <name>
scheduler:history --limit=25 --status=failed
```

`scheduler:list` prints the declarations. `scheduler:keep` reconciles the next
occurrences once. `scheduler:run` queues an immediate occurrence.
`scheduler:history` reads outcomes. Import `createSchedulerCommands` from
`@db3.ai/app/scheduler/commands` for embedded runners.

## Runnable example and testing

The shipped [daily summary job](./examples/WriteDailySummaryJob.ts),
[registration function](./examples/registerDailySummary.ts) and
[isolated runner](./examples/runDailySummary.ts) demonstrate a real SQL queue.
Copy the example directory into an independent app's `examples` directory and
run `npx tsx examples/runDailySummary.ts` with dedicated test SQL credentials.
It creates/removes a `db3_app_test_*` database and temporary local storage.

The runner keeps the schedule twice and checks that one 09:00 run waits, queues a
run now, processes it and checks that one next run still waits. It never sleeps.
The website includes the exact consumer-copyable test. Framework contributors run
`npm run test:service --workspace packages/app -- scheduler`.

A daily local time may not occur during a spring DST transition (that day has no
run) and may map to two UTC minutes during an autumn transition (that day runs
twice). Runs are keyed by UTC minute, not by a local business date. There is no
exactly-once side-effect guarantee: make scheduled jobs idempotent.
