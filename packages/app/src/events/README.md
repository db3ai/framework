# Events

`@db3.ai/app/events` provides the typed dispatcher at `app().events`.

## Run a note event

Complete [Installation](https://db3.ai/docs/installation), then run this from your independent application:

```sh
mkdir -p examples
cp -R node_modules/@db3.ai/app/src/events/examples/. examples/
npx tsx examples/runNoteEvents.ts
```

Expect `index:one`, `first:one`, `index:two`, `after:four`, with
`rejected: true` and `hasListeners: false`. The third dispatch stops on error.

Copy the exact test from [Events](https://db3.ai/docs/events#testing) into `tests/events/runNoteEvents.test.ts` and run:

```sh
npx vitest run tests/events/runNoteEvents.test.ts
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --types node --skipLibCheck examples/*.ts
```

[Listener and constructor contracts](https://db3.ai/docs/events-api)

## Defining And Dispatching Events

Events are normal classes containing application data. Prefer past-tense names
that describe something that has already happened:

```ts
class WebsiteCrawled {
	constructor(
		readonly websiteId: string,
		readonly crawlId: string,
	) {}
}
```

Register listeners during application boot, then dispatch an instance:

```ts
const unsubscribe = app().events.listen(WebsiteCrawled, async event => {
	await updateSearchIndex(event.websiteId);
});

await app().events.dispatch(new WebsiteCrawled(websiteId, crawlId));

unsubscribe();
```

Each exact class keys its listeners and supplies the inferred callback type.

Use `once(...)` for a one-shot listener:

```ts
app().events.once(WebsiteCrawled, event => {
	app().log.info({
		websiteId: event.websiteId,
	}, 'Observed the first completed crawl');
});
```

Inspect registrations with `hasListeners(EventClass)`. Use
`forget(EventClass)`, `clear()` or `App.close()` for teardown.

## Execution And Errors

`dispatch(...)` awaits the listeners registered at the start, in order.
It rejects on the first listener failure. Earlier side effects may already
have committed. Unsubscribe affects subsequent dispatches. Prefer immutable
event data because the listeners share one instance.

## Process And Durability Boundary

Events live in the current process. Use a queued job for retries, delays or
delivery to another process. Use an outbox or reconciliation when a database
commit and the work it schedules must stay consistent. Queue lifecycle observers
track queue-driver transitions and isolate observer failures.
