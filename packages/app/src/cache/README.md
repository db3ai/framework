# Cache

`app().cache` selects one named store. Cache Manager supplies TTL and
process-local factory coalescing.

## Run a note-summary cache

Run from an [installed application](https://db3.ai/docs/installation).

```sh
mkdir -p examples
cp -R node_modules/@db3.ai/app/src/cache/examples/. examples/
npx tsx examples/runNoteCache.ts
```

The lab tests coalescing, owner isolation, invalidation, recovery and shutdown.

Copy the test from the [Cache guide](https://db3.ai/docs/cache#testing).

```sh
npx vitest run tests/cache/runNoteCache.test.ts
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --skipLibCheck examples/*.ts
```

The tests use the real store with a controlled clock. [Cache API](https://db3.ai/docs/cache-api)

## Get Or Set

Concurrent misses share one `getOrSet` factory per cache instance.
Authorize private data first and include the owner and operation in the key.

Durations are milliseconds. The TTL can use the factory result and zero
disables expiry. The threshold can use the cached value and start a refresh
while the caller receives that value.

```ts
const stats = await app().cache.getOrSet(
	`notes:v1:${ownerId}:count`,
	() => loadNoteCount(ownerId),
	{
		ttl: ({ count }) => count === 0 ? 5_000 : 30_000,
		refreshThreshold: ({ count }) => count === 0 ? 0 : 2_000,
	},
);
```

## Other Operations

```ts
await app().cache.set('feature:enabled', true, {
	ttl: 60_000,
});

const enabled = await app().cache.get<boolean>('feature:enabled');

await app().cache.forget('feature:enabled');
await app().cache.clear();
```

`forget` acknowledges an absent key too. An accepted factory can refill the
key. Store JSON values such as `null` and `false`. `undefined` means a miss.
Keys use JavaScript `trim()`, including removal of U+FEFF at the ends.
U+0085 remains part of the key. A key must be nonempty after trimming.

## Configuration

The selected store name, Redis URL and namespace use JavaScript `trim()`.

```ts
const cache = {
	default: 'memory',
	stores: { memory: { driver: 'memory', ttl: 300_000, maxEntries: 1000 } },
};
```

Memory stores evict least-recently-used entries and copy values by default.
`clone: false` shares an object within a process until its key is replaced.

Redis uses the official `@keyv/redis` adapter:

```ts
const cache = {
	default: 'redis',
	stores: {
		redis: {
			driver: 'redis',
			url: 'redis://127.0.0.1:6379',
			namespace: 'my-app-cache',
			ttl: 300_000,
			connectionTimeoutMs: 5000,
			clearBatchSize: 1000,
			throwOnConnectError: true,
			throwOnErrors: true,
		},
	},
};
```

Use a distinct Redis namespace of letters, digits, underscores or hyphens.
`clear()` scans and unlinks only its own prefix. Set both flags to `false`
to use the source during Redis failures. Reads miss, clearing is best effort
and later operations can reconnect.

## Lifecycle And Boundaries

`App.close()` disconnects the store. Keep authoritative values in the source
of record. Factory failures and reported store errors reject the operation.
