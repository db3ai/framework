# Cross-edition queue verification

## Shared Redis queue

Use the Redis queue driver in each edition. The TypeScript implementation
in this checkout targets the same format as Go and Rust v0.1.0. The released
TypeScript App 0.1.1 expects an inline job ID and cannot consume native jobs.
The package version inside a local build alone does not prove compatibility.

| Edition | Connection and prefix | Worker entry point |
| --- | --- | --- |
| TypeScript | `new RedisQueueDriver({ url, keyPrefix: prefix })` | `new QueueWorker(app.queue, 'notes').workOnce()` |
| Go | `redis.Open(ctx, redis.Options{URL: url, Prefix: prefix})` in `queue/redis` | `worker.RunOnce(ctx)` |
| Rust | `RedisQueueDriver::connect(&url, &prefix, RedisQueueOptions::default()).await` with `redis-queue` | `worker.run_once(&stop).await` |

Use the same Redis endpoint, logical database, explicit environment prefix and
queue name. Register every job on every eligible worker. For example, all three
peers handle `notes.preview` on `notes`. A job goes to one available worker.
Use separate queues for capabilities that only one worker implements.

Agree the JSON fields, job name, retries and idempotency key before sending
work. Use strings for integers outside JavaScript's safe range. Pass identifiers
instead of credentials. Authenticate the Redis connection, restrict access and
check application permissions when loading a record. These checks cover
ordinary Redis jobs. SQL-backed run history, application-specific handlers and
external effects need separate contracts.

### Roll out and roll back

1. Prefer a fresh prefix. Start compatible consumers there, switch producers
   once and let the old workers drain the old prefix, including delayed jobs.
   Account for failed jobs before retiring their replay handlers.
2. To reuse a prefix, stop all old producers and workers first. Wait for
   in-flight work to finish or its reservations to expire. Check the backlog
   and rehearse with a disposable copy. The new driver reads legacy inline IDs
   and preserves the previous attempt count.
3. Keep old binaries off the upgraded prefix. For rollback, route new work to
   the isolated legacy pool and let compatible workers finish the new backlog.
   Never replay both copies of the same effect without deduplication.

### Verify with real workers

From the TypeScript repository root, use Node 24, the toolchains specified by
the native checkouts and a disposable local Redis 7.2 server. Supply absolute
checkout paths and a loopback URL with a port and database number.

```sh
npm ci
export DB3_GO_CHECKOUT="$(cd ../framework-go && pwd)"
export DB3_RUST_CHECKOUT="$(cd ../framework-rust && pwd)"
export DB3_TEST_REDIS_URL=redis://127.0.0.1:6379/0
export DB3_CONTRACTS_DIR="$PWD/contracts"
export RUST_MIN_STACK=16777216
sh contracts/redis-workers/verify.sh
(cd "$DB3_GO_CHECKOUT/queue/redis" && go test -mod=readonly -count=1 -run TestTypeScriptInteroperability .)
(cd "$DB3_RUST_CHECKOUT" && cargo test --locked -p db3-app --no-default-features --features redis-queue --test queue_redis)
```

The first check compares embedded Lua across editions, builds the
[Go](redis-workers/main.go) and [Rust](redis-workers/main.rs) peers and runs
[all nine dispatch and worker combinations](redis-workers/verify.ts). A final
concurrent round checks three distinct claims, retained results, an empty queue
and no terminal failures. The native suites use the [same fixture](fixtures/redis-queue-v1.json)
and [TypeScript peer](redis-queue-peer.ts) to test handoff across attempts,
deferral, failure inspection and replay.

### Keep the drivers in sync

The field in `<prefix>:jobs` is the job ID. The JSON value holds the original
envelope. The claims hash stores the attempt count and current token. Redis
time controls expiry. Only a current, unexpired reservation may renew, settle
or release work. Deferral refunds an attempt. Keep handlers idempotent because
an external write can succeed before that worker loses its lease.

Edit [the Lua source](../packages/app/src/queue/drivers/redisQueueScripts.ts)
once, then run the following in coordinated development checkouts. Review the
generated diffs and run all three checks above before releasing any writer.

```sh
node contracts/redis-queue-scripts.mjs "$DB3_GO_CHECKOUT" "$DB3_RUST_CHECKOUT" --write
```
