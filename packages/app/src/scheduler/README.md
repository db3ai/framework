# Scheduler

Schedules are declared in application code and run as ordinary queue jobs. There is
no scheduler process and no cron: each run is a delayed job that waits in the queue
until it is due, and the process that takes jobs runs it like any other job.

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

Declare schedules in every process the same way you register jobs. The code never
says which process runs them.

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
3. A run that is late, because no process was taking jobs at its time, runs once
   when one starts. The next run is the next due time after now; missed minutes are
   not caught up one by one.

If the next run cannot be queued (the database or queue is briefly away, or the
app is mid-change, such as being enabled), the error is logged and the process
tries again after 5 seconds, doubling up to every 5 minutes, until it succeeds.
A minute whose row never reached the queue (a failed dispatch, or a process that
stopped between claiming and dispatching for over a minute) is taken over, so the
schedule keeps running. Turning an app off or upgrading it cancels its waiting
runs; if the change is refused they are queued again, including schedules whose
job comes from a factory.

`keep()` at start also replaces a run whose job was lost. There is no polling of
its own: the delayed job waits in the queue driver. On the database driver an idle
worker checks every second (`QUEUE_WORKER_INTERVAL_MS`); on the Redis driver it
blocks until a job is pushed or the next delayed job is due.

Which process takes jobs is deployment config. By default one process, the app's
web process, takes every queue and so also keeps the schedules. To split jobs out,
give processes queues in `db3.app.json` (Cloud passes them to the process as
`DB3_QUEUES`): any process that takes jobs keeps the schedules, so nothing else
needs to move.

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
scheduler:run <name>
scheduler:history --limit=25 --status=failed
```

`scheduler:list` validates and prints the declared schedules. `scheduler:run`
queues one run of a schedule now, beside its regular runs; a worker performs it.
`scheduler:history` reads recent runs. `createSchedulerCommands` is available
through `@db3.ai/app/scheduler/commands` for embedded runners.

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
