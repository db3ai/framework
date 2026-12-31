# Python · Self-hosted AI and worker preview

## Getting Started

Choose the [AI Server walkthrough](../examples/ai_server/README.md) for semantic search on a CPU, or follow the Redis example below for a worker with no machine learning packages.

A db3 application can dispatch a job to a Python process on the same machine or a separate host. Both sides use the same Redis database, key prefix, queue name and job name. The Python process loads its model once and can serve many jobs. You can keep the web application in TypeScript, Go or Rust.

Use Python 3.11 or newer on macOS or Linux with an isolated Redis server. If you already installed the wheel with the Redis extra and ran `db3-ai init my-worker`, run the examples inside `my-worker` and start at the two export commands. The examples were tested on Redis 7.2. Use a new prefix for each environment. Do not point the demo at production.

```bash
python3.11 -m venv .venv
source .venv/bin/activate
python -m pip install '.[redis]'
export QUEUE_REDIS_URL=redis://127.0.0.1:6379/0
export QUEUE_REDIS_PREFIX=db3_classifier_demo
```

Run one complete job without an external AI service. Leave other workers off this queue during the walkthrough.

```bash
id=$(python examples/ai_worker.py --send "My password reset link is broken")
python examples/ai_worker.py --once
python examples/ai_worker.py --result "$id"
```

Expect a successful attempt followed by `{'label': 'support'}`. The ID is an opaque string. The example keeps successful results for five minutes. If you see `None` from `--once`, no job was available. Check that the prefix and Redis URL match and another worker has not consumed the job.

For a service that stays running, start this command in a terminal with the same environment, then submit jobs from your application. Press Ctrl+C to drain in-flight attempts and exit.

```bash
python examples/ai_worker.py --slots 2
```

## Handle Requests

The AI Server provides authenticated loopback HTTP for model discovery and embeddings. Keep browser requests, user validation and access checks in your existing web application. Accept the request, dispatch a job, then return the ID to the authorised caller. A Python HTTP router, middleware and request context are planned.

For example, use a TypeScript db3 0.2.0 app configured with the Redis queue driver. Its `keyPrefix` must match `QUEUE_REDIS_PREFIX`.

```typescript
const id = await app.queue.dispatch('ai.classify', {
	text: 'Could we book a demo?',
}, { queue: 'ai', maxTries: 2 });
```

After the worker finishes, `await driver.inspect(id)` returns the retained receipt with `result.label` set to `sales`. Use a completion notification or an existing status endpoint to show the outcome. See complete senders for [TypeScript](../examples/dispatch.mts), [Go](../examples/dispatch.go) and [Rust](../examples/dispatch.rs).

## Handle Data

The [website search client](../examples/ai_server/search.py) stores one site in one SQLite database. It checks the model ID and passage hash before reusing a vector, replaces changed passages atomically and removes deleted paths. Use a separate index when evaluating a new model.

Send portable JSON containing an object. Use strings for identifiers, large integers and exact decimal values. Prefer an authorised reference to large documents over copying them into the queue. Recheck access inside the worker when resolving references. Save durable outputs in application storage using the job UUID as an idempotency key. Python models, migrations, cache and file storage remain planned.

## Realtime

Idle slots block on Redis stream notifications or the next due job. A successful retained result publishes the job ID to `<prefix>:results`. A subscriber can then inspect the receipt. Subscribe before dispatch to avoid missing a fast response. Pub/Sub does not replay missed notifications. Check retained state after reconnecting. Public WebSocket subscriptions and authorised channels remain planned.

## Workflows

For background embeddings, use `db3-ai worker` with the dedicated `embeddings` queue and `ai.embed` job. See [HTTP and Redis payloads](../examples/ai_server/README.md#background-jobs). The classifier below uses a separate queue.

Use a dedicated queue for each set of registered handlers. Any consumer listening on a queue can claim its next job. An unknown job fails permanently. A worker serving `ai` must implement every job routed there.

```python
import os
from db3 import RedisQueue

async def submit(text: str) -> str:
	"""Queue a classification and return the broker ID."""
	async with RedisQueue(os.environ["QUEUE_REDIS_URL"],
			prefix=os.environ["QUEUE_REDIS_PREFIX"], queue="ai") as queue:
		return await queue.dispatch("ai.classify", {"text": text}, max_tries=2)
```

- `work_once()` claims at most one delivery and returns an attempt or `None`. Attempt status can be `succeeded`, `released`, `failed` or `lost`.
- `serve(stop)` runs bounded asynchronous slots. Setting the supplied `asyncio.Event` requests a drain. Redis connection errors propagate to the process supervisor.
- Times are in seconds. Default lease duration is 60, handler timeout is 300 and retry delay is 5. Leases renew during processing. A stale token cannot complete a recovered job.
- Jobs can be delivered more than once. The same `job.uuid` survives a retry. Use it to deduplicate writes and provider calls. A timeout cannot undo external effects or stop a running thread.
- Raise `RejectJob` for terminal invalid input. Other handler errors can retry within `maxTries` and the optional retry deadline. The worker honours linear or exponential backoff supplied by the producer.
- `queue.inspect(id)` reads an active job or a successful receipt. Missing, failed, expired and unretained results can all return `None`. Terminal failures go to the shared failure list. Worker result retention defaults to 60 seconds. Set `result_ttl=0` to disable it.

Only send standalone jobs. Chains are rejected and batch coordination, cancellation, scheduling, other queue drivers and workflow design remain future work.

## Cloud

Run the Python service separately from the web application and provide its environment through your process supervisor. Allow shutdown time for in-flight requests. Start with one slot for a large model. Increase slots for concurrent network requests after measuring memory and latency. Multiple processes may each load a model copy. Python Cloud deployment, release tooling and automated scaling remain planned.

## AI

The [AI Server](../examples/ai_server/README.md) imports one pinned MiniLM revision, verifies files offline and returns 384-dimensional vectors. Install only the adapters you use. The base package imports no inference libraries.

```python
from db3.ai import Embeddings

model = Embeddings(threads=2)
try:
	result = model.create({"model": model.name, "input": "Loft conversion prices"})
	print(len(result["data"][0]["embedding"]))
finally:
	model.unload()
```

Run `db3-ai prepare` once before this example. The synchronous API loads lazily. Use `asyncio.to_thread` from async code or the built-in Redis handler.

The [example worker](../examples/ai_worker.py) fits a small naive Bayes classifier on synthetic enquiries. It accepts 1–8,192 characters of nonblank text and returns `sales`, `support` or `review`. Unknown vocabulary and ties go to review. This model demonstrates queue integration and needs no AI package.

To bring your own model, initialise it once before starting the worker. For example, this function takes an existing db3 queue and a synchronous model with a thread-safe `predict(text)` method returning a label.

```python
import asyncio
from db3 import Job, RedisQueue, RejectJob, Worker

async def serve_model(queue: RedisQueue, model, stop: asyncio.Event) -> None:
	"""Share one loaded model across deliveries in this process."""
	async def classify(job: Job) -> dict[str, str]:
		"""Validate the input and keep blocking inference off the event loop."""
		text = job.data.get("text")
		if not isinstance(text, str) or not text.strip() or len(text) > 8192:
			raise RejectJob()
		return {"label": await asyncio.to_thread(model.predict, text)}

	await Worker(queue, {"ai.classify": classify}, slots=1).serve(stop)
```

For a native async API, await the client directly. Keep provider SDKs and model libraries in the worker application. Set provider timeouts and choose separate processes for CPU-heavy workloads where appropriate. Provider adapters, tools, streaming and the coding and security agents remain planned.

## Authentication and Security

Only registered Python functions execute. Never evaluate instructions as Python code or import a module named by a job. Keep Redis private and restrict credentials. A prefix separates key names and grants no access rights. Treat incoming data and model outputs as untrusted.

The original input appears in the queued job, retained result and potentially the failed-job list. Keep credentials out of payloads and avoid personal data in the demo. Resolve user and tenant permissions from trusted storage before acting on a job or exposing its result. A job ID alone is insufficient. Built-in Python identity, sessions, policies and security middleware remain planned.
