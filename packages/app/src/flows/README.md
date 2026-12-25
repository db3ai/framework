# Flows

A flow is a file in the app's repo, `db3/flows/<name>.flow.json`, that wires the app's
blocks into a durable, observable process on the queue. Every app has `app().flows`; pass
code blocks with `new App({ flows: { blocks } })` and install `QueuedJob`, `FailedJob` and
`...FLOW_MODELS`. The visual editor (`FlowEditor` in `@db3.ai/flow-designer`) edits the same
files in Dock, in Cloud and in an app, so simple flows can be sketched with a client and
then run as they are.

## Runnable flow and testing

Copy the installed package's `src/flows/examples/` into `examples/`, then run
`npx tsx examples/runTextFlow.ts` with disposable SQL credentials. It creates and removes
its own test database and flows folder. Two blocks normalize and format text; the lab checks
steps, progress, a failure on blank input and original/latest replay after a repair. The
website includes the exact `tests/examples/runTextFlow.test.ts` consumer test.

## The flow file

```json
{
	"schemaVersion": 2, "id": "01JD7V0Q8M4V7K9R2S6T3W5X1Y", "name": "lead-intake",
	"inputs": { "email": { "type": "string", "required": true } },
	"outputs": { "kind": { "type": "string", "value": "{{classify.kind}}" } },
	"steps": {
		"classify": { "type": "app.classify-lead", "config": { "email": "{{input.email}}" } },
		"crm": { "type": "app.add-to-crm", "config": { "apiKey": { "secret": "CRM_KEY" } } }
	},
	"edges": [["input", "classify"], ["classify.lead", "crm"]]
}
```

- Steps are keyed by readable names; `edges` say only what runs after what. `layout` keeps
  canvas positions last, so moving a box leaves the logic untouched.
- References: `{{input.x}}`, `{{step.field}}` (only steps that run before this one), `{{env.X}}`.
  A setting that is exactly one reference keeps the value's type. Secrets are written
  `{ "secret": "NAME" }` and show as `[secret NAME]` in run history.
- Exits: a block declares `exits` (or `exitsFor(config)`) and returns `exit(name, values)`.
  Edges leave through `step.exit`. Every step also has an `error` exit: after its last
  retry, a step with an `error` edge takes it (output `{ error: { name, message } }`) and the
  run carries on; without one the run fails. `control.switch` and `control.if` are built in.
- Branches: a step is queued once any edge into it is taken and the rest are decided, and
  skipped when none is. Steps on separate branches run side by side as separate jobs.
- Checks: `saveDefinition` and `definition` run `FlowGraphCompiler`, which rejects unknown
  block types and settings, missing exits, loops, unconnected steps, and references to
  steps that do not run first or outputs they do not have.

## Blocks

A code block is one `defineBlock` with named inputs, outputs, settings and one function:

```ts
import { defineBlock, type FlowValues } from '@db3.ai/app/flows';

export default defineBlock<FlowValues & { text: string }, FlowValues & { text: string }>({
	type: 'text.uppercase',
	name: 'Uppercase',
	inputs: { text: { type: 'string', required: true } },
	outputs: { text: { type: 'string', required: true } },
	run: input => ({ text: input.text.toUpperCase() }),
});
```

A step's `config` supplies the block's inputs and settings. The context gives the run and
step and a durable `log(level, message, data)`. Keep database work in app-owned blocks
with scoped models; there is no generic SQL block. `editor` hints on a value (label,
placeholder, rows, component) shape forms without changing validation.

Built in: `control.switch`, `control.if`, `agent.run` (an agent from `db3/agents`; with
`returns` it answers in fields, and `exitOn` picks the exit from one of them), and two
steps that use another flow: `flow.run` waits for its outputs, `flow.start` carries on at
once with the new `runId`. Their settings are the other flow's inputs.

`agent.run` starts a new conversation for each attempt. The workflow provides prompt
placeholders. The host supplies the run identity and owns conversation authorization.
The step timeline links the agent's reply to its saved conversation.

## Starting, runs and replay

```ts
const run = await app().flows.start('lead-intake', { email });
const details = await app().flows.runDetails(run.id!);
const { runs, total } = await app().flows.findRuns(run.flowId!, { status: 'failed', page: 1 });
await app().flows.replay(run.id!, { definition: 'original' });
```

Each run keeps a snapshot of its flow file. Replay with `original` uses the snapshot;
`latest` reads the file again. The snapshot holds settings, not code: version block types
when a change would break old runs, and make side-effecting blocks idempotent. Values at
every step are captured (up to one megabyte), so keep credentials out of them.

## Triggers

Register flow routes and schedules at startup.

```ts
import { registerFlowTriggerRoutes } from '@db3.ai/app/flows/fastify';
await registerFlowTriggerRoutes(server, () => app().flows.triggers);
await app().flows.triggers.schedule(app().scheduler); // before starting the queue worker
```

```json
"triggers": {
	"website": { "type": "trigger.webhook", "config": { "token": { "secret": "LEAD_WEBHOOK_TOKEN" } } },
	"contact": { "type": "trigger.form", "config": { "title": "Contact us", "thanks": "Thanks!" } },
	"nightly": { "type": "trigger.schedule", "config": { "every": "day", "at": "07:00" } }
}
```

- Post JSON inputs to `/_db3/flows/<flow>/<trigger>` with bearer authorization. A 202 response
  includes the run ID. Retries with the same `Idempotency-Key` and inputs reuse that ID.
- Open `/_db3/flows/<flow>/<trigger>/form` to submit flow inputs. `editor` supplies labels,
  `embedOn` limits embedding, and `turnstileSiteKey` and `turnstileSecret` enable Turnstile.
- Schedule uses fixed `input` and starts the current definition by flow ID.
  Set `every` to `minute`, `hour` or `day`. Daily schedules default to midnight UTC.
  Use `at` in HH:MM and an IANA `timezone` for a local daily time.
  A late occurrence opens the next future slot. On MariaDB the run and receipt
  commit together, as do a waiting step and its accepted child.

## Where flow files live

`FileFlowDefinitionStore` reads `*.flow.json` files, writes them with a stable key order
and tabs, and uses SHA-256 revisions for optimistic saves. Give it a `root` folder, or a
`FlowFileSource` (`list`, `read`, `write`) for files kept elsewhere, such as Cloud's git
branches. `ConsoleFlowRuns` (in `@db3.ai/app/console`) reads runs with plain SQL for hosts
that reach the app's database without running the app.
