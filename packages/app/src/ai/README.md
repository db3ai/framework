# AI

Build AI features inside your db3 application with `app().ai` and `Agent`.
The service owns provider execution, rate limits and request tracking. Your app
owns prompts, tools, authorization, storage destinations and commercial policy.

## Start in your app

The generated app configures `new App({ ai: config.ai })` and includes
`AiConversation`, `AiMessage`, `AiRequest`, `AiRateLimitBucket` and
`AiRateLimitReservation` in its migration registry. Set `OPENAI_API_KEY` and
`OPENAI_MODEL` in the server `.env`, apply migrations and restart. Existing apps
must register these models and generate a committed migration before using AI.

```ts
import { app } from '@db3.ai/app/server';

const result = await app().ai.generateTextWithResponse({
	instructions: 'Summarise this note in three short points.',
	input: note.body,
	maxOutputTokens: 400,
}, { user: userId, scope: teamId });
```

`generateText()` returns a string. `generateTextWithResponse()` also returns the
saved request and conversation IDs. Direct generation tracks a conversation but
does not replay its previous messages; use an agent for conversational memory.

## Context measurements and provider compaction

Agents can return the Responses SDK's `contextManagement` settings from
`modelSettings()` to enable provider-managed compaction. These settings are sent
only to direct OpenAI attempts. `contextWindowTokens(model)` defaults to `null`;
an application may override it with a verified model capacity. No capacity is
inferred from the model name or from cumulative billed usage.

With durable streaming enabled, snapshots and `context.changed` events expose
`context`: model, capacity, last measured input tokens, compaction status and
count. Input usage is per completed model call. It becomes unknown during and
immediately after compaction, since that response's usage describes its original
input. The next model response supplies a fresh measurement.

A successful run checkpoints input from its latest native compaction item along
with provider finalization under the existing writer fence. The encrypted item
is passed unchanged on continuation; it is not a human-readable summary. The
watermark excludes queued followups, which remain eligible for subsequent turns.
The full `AiMessage` transcript remains available. Checkpoints are private and
are not part of any snapshot or live event, including admin views. A changed
model replays ordinary saved history instead of reusing an incompatible checkpoint.
Credit-settlement retries reuse finalized output without calling the model again.

Compaction does not make arbitrarily oversized tool results safe: applications
must bound those results before the next request. Context-limit errors retain a
safe provider code in ordinary run projections so applications can offer recovery
without exposing provider diagnostics or automatically replaying mutations.

## Agents and function calls

Create a class under your app's `server/agents/` directory extending `Agent`.
Implement `instructions()` and `tools()`. Use the exported `tool` helper with a
Zod parameter schema to expose an application function. Install `zod` as an app
dependency when importing it in your tools.

See [HelpAgent.ts](./examples/HelpAgent.ts) for a tested function-calling agent.
To let an agent read or change what the app's routes offer, give it those routes
with `appAgentTools` instead of writing tools that repeat them: it calls them with
the same checks as people and MCP agents. See
[Describe routes once](../apps/README.md#describe-routes-once-checks-docs-and-ai-tools) for choosing and pinning them.
Its context selects a trusted storage path, user and scope. `run(message)`
returns final output and saved IDs; `stream(message, emit)` emits typed events
and returns null after a `run.error` event. A conversation can be resumed by
supplying its ID with matching user, scope and agent identity.

### Show an agent files

`input(message, files)` takes up to eight media file ids and gives the model those
files with the message: images, PDF, Word, Excel, CSV, TSV, Markdown, text and
videos (MP4, QuickTime, WebM).
Store them through an [upload route](../apps/README.md#upload-routes-one-way-files-come-in)
first (`AGENT_FILE_TYPES` lists the kinds, exported from `@db3.ai/app/ai`), then check the caller may read each
file; the agent does not. Other types are refused before the run starts.

- Images are scaled to 1600 px WebP and shown as pictures.
- Videos are never sent to the model: it gets one line with the file's name, id,
  type and size. Give the agent a tool to work with the file, such as one that
  copies it into a coding workspace with an [`appRouteLink`](../apps/README.md#short-lived-links),
  where it can convert it and look at frames. The `web-video` skill explains that work.
- Documents are uploaded to the OpenAI account once, streamed from storage, and
  sent by file id. The id is kept in the media file's `meta.aiFiles` for that
  account, so later turns do not upload again. OpenAI reads PDFs as text and page
  images, Word as text, and the first 1,000 rows of each sheet with a summary.
  A run that sends a document uses only the OpenAI provider, which holds the file.
- OpenAI reads Word documents as text only, so the pictures inside a `.docx` are
  sent after it as images, through `app().media.documentImages()`. Each follows a
  line with its media id, alt text and the text just before and after it, so the
  model knows where it sat and can hand the id to a tool, such as one that copies
  it into the app. Pictures it cannot read, such as EMF charts, are named instead.
- When files are attached, the agent also gets `read_attached_rows`, which reads
  any rows of an attached CSV, TSV or `.xlsx` through `app().media.readRows()`,
  so it can look past the first 1,000. Set `attachedRowsPerRead` (200 by default)
  for the most rows one call returns. It reads only files attached in the
  conversation.

The ids are saved on the user message as `files`, replayed in later turns and
returned as `files` by `agentConversationTimeline()`. A file deleted later
becomes a short note, so the conversation keeps working.

Agents default to a maximum of eight model turns per run. Override the protected
`maxTurns` property with a number to change that limit, or with `null` to allow
the agent to finish without a turn ceiling. For example,
`protected override readonly maxTurns = null;` applies to live runs, queued runs
and resumed conversations. A model turn can request tools or produce the final
answer; the agent stops naturally when it returns its final answer.

The last allowed turn asks the model, for that call only, to call no more tools
and tell the person what it finished, what is left and that they can say
"continue". If it calls a tool anyway, the run still ends normally, with a short
"I stopped after N steps" answer. So reaching the limit is a progress report the
person can carry on from, never an error.

### Progress updates while an agent works

Text the model writes before it calls a tool is saved as its own assistant
message (`metadata.eventType: 'assistant_update'`) in the order it was said, so
`agentConversationTimeline()` shows each update between the tools around it,
live and after a reload. The final answer is saved separately as before.

A model can go quiet for many tool calls. Set `progressUpdateSeconds` and the next
model call after that many seconds without any text from the agent is asked, for
that call only, for one or two sentences on what it has done and what it is doing
now. The note is never saved. It is off (`null`) by default.

```ts
class BuildAgent extends Agent {
	// Up to 60 model calls a turn; the 60th reports where it got to.
	protected override readonly maxTurns = 60;
	// After 90 quiet seconds, the next model call gives the person an update first.
	protected override readonly progressUpdateSeconds = 90;
}
```

Register `AgentRunJob` on the queue and call `registerQueuedAgent(name, Class)`
at boot in both web and worker processes before using `agent.queue(message)`.
Its constructor context must be serializable. Queued agents require the normal
queue models and a worker listening on the selected queue.

## Background conversations

Enable `ai.streaming.enabled` with the existing conversation, message and request
models. Subclasses replacing model fields include `AiConversation.streamFields(field)`
and `AiRequest.admissionFields(field)`. Apply an application migration for these
fields. There is no stream-event table, delta journal, replay cursor or publisher
maintenance job. Apps upgrading from the earlier journal implementation should
drop `ai_stream_events`, `stream_sequence` and `stream_published_sequence` after
stopping old API/worker processes; retain `stream_state` and admission fields.

Register `AgentRunJob` and your agents in API and worker processes. Configure the
existing [WebSockets worker bridge](../websocket/README.md) for separate processes.
An authenticated send route validates input, derives ownership and returns HTTP
202 from the same API a scheduled job uses:

```ts
const run = await new HelpAgent({
	user: authenticatedUserId,
	scope: authorizedTeamId,
	guidePath: 'help/guide.md',
	conversationId: body.conversationId ?? undefined,
}).queue(body.message, { idempotencyKey: body.idempotencyKey });
// { conversationId, aiRequestId, jobId, traceId }
```

Admission saves the request, user message and conversation state before awaiting
the ordinary queue dispatch API. Dispatch returns an opaque job ID after driver
acceptance; AI does not inspect the queue driver. SQL and Redis are supported.
A rejected dispatch retains the request as failed and clears its queued stream
state. Saving records and publishing the job are not an atomic operation: a crash
between them can leave an unqueued request. Commit any caller-owned SQL transaction
before queuing through an external broker. A followup
on an active conversation joins its FIFO queue; it does not interrupt the active
provider call. Each turn loads fresh saved history when execution begins. Future
queued messages are excluded from the current turn's provider input. The existing
queue defers followers without spending attempts. Apps can refresh domain context
in `beforeQueuedRun(root, conversation)`, after ownership is claimed but before
instructions and credit allowance are evaluated. The hook must recognize same-root
retries. It also restores product policy for settlement-only retries; skip domain
activation when `root.response.providerFinalized` is true. Pin state-dependent
product decisions on the root so a retry cannot change the original charge.

The browser client creates one submission UUID per intentional send and keeps it
for `retrySend()` after an uncertain HTTP response. A key is scoped to actor, scope
and agent; changed input with the same key returns 409. Scheduled jobs can omit it.
A concurrent duplicate briefly waits for the original queue acknowledgement; if
it remains unconfirmed, it returns 409 and can be retried with the same key. A
failed submission with no receipt returns 409; an intentional new send needs a new
key. Existing receipts are reused even after execution completes. An outbox and
automatic recovery of requests interrupted before dispatch are not provided.

Workers emit live events without knowing whether anyone is watching. Text deltas
coalesce in memory (100 ms by default) and never write SQL. Existing message/tool
save boundaries publish complete canonical items. Final assistant output uses the
same identity as its live partial. Transport failures do not fail or retry provider
work. Bounded in-memory delivery can drop updates; there is no delivery guarantee.

The conversation record owns current run state and writer fencing. Existing queue
claims and retries handle worker failure. Provider completion is durable before
billing settlement, so settlement retries do not call the provider again. Individual
tool completions are saved as they finish, including parallel tools. Tools still own
their idempotency/checkpoints for external effects. Applications with custom queue
adapters delegate retry/failure hooks to `AgentRunJob`; released attempts show
`waiting`, and terminal failure clears the active state through a fresh writer.

Configure `ai.streaming.onRunStateChanged(conversation)` to invalidate an
application-owned activity channel after committed admission, run status or
queued-input changes. It covers direct and queued agents, including queue retry,
Stop and terminal recovery; message saves, text deltas and tool progress alone do
not invoke it. The callback reloads current state after the outer transaction
commits, is suppressed on rollback and cannot fail agent execution. Choose and
authorize recipients in the application. Publish a content-free invalidation and
reload the authorized aggregate on initial subscription, reconnect and focus;
no browser activity polling is required. Delivery is best effort, not an outbox.

### Reading and attaching

Set `ai.streaming.authorize` and `authorizeStop` to application resource policies.
Missing policy denies access. Reads require trusted `{ userId, scopeId? }`. Register
an app socket channel `ai:conversation:{id}:conversation` whose subscription and
every-delivery authorization call `conversations.authorized(actor, id, view)`.
Resolve current membership in socket policy; a known ID never grants access.

Map ordinary authenticated JSON routes to the service:

| Route | Service |
| --- | --- |
| `GET /conversations/:id/snapshot?view=conversation` | `load(actor, { conversationId, view })` |
| `GET /conversations/:id/history?view=conversation&before=…` | `load(actor, { conversationId, view, before })` |
| `POST /conversations/:id/stop` | `stop(actor, { conversationId })` |

Snapshots contain `timeline`, `run`, `activity`, `queued` and `older`, plus
conversation/view identity. Recent history defaults to 40 message rows (maximum
100); `older` follows database message order. HTTP returns full display-ready
items, including tool results. Oversized socket items cause an ordinary history
refresh. There are no mandatory “open details” placeholders.

Import browser APIs from `@db3.ai/app/ai/client`:

```ts
const http = createAgentConversationHttp({ baseUrl: '/api/conversations', view: 'conversation' });
const conversation = createAgentConversation({ view: 'conversation', http: { ...http, send }, realtime });
const detach = conversation.onChange(state => render(state));
await conversation.open(conversationId);
await conversation.send('Continue with the next section'); // Queues when already running.
// On view disposal: detach(); conversation.dispose();
```

See the [complete adapter example](./examples/createHelpConversationClient.ts).
The app supplies its contextual send route and shared socket owner, then renders
the returned state. `stream(id, callback)` offers observational snapshot/event/
connection/error notices. The HTTP helper accepts injected fetch and headers.

The realtime adapter subscribes to event `updates` on
`ai:conversation:<id>:<view>`. Forward every subscription/reconnection acknowledgement
to `subscribed()`, frames to `update(value)`, transport health to `connection(state)`
and access loss to `denied()`. Cleanup removes only this subscription.

The client loads saved history, subscribes, then refreshes history again to cover
messages saved during connection. Reconnect repeats that refresh. Canonical items
replace live partials by identity; partial prefixes can be missing until save.
There is no delta replay or polling timer. `refresh()` also works when the socket
is offline. `loadOlder()` pages saved history; loaded pages are reconciled on refresh.
Disposal aborts viewer reads and listeners; it never stops worker execution.

### Conversation attention, unread chats and notifications

Completed, failed and blocked runs save the latest attention occurrence in
`stream_state` atomically with the terminal state, with the person who asked
for the run as its recipient. Cancelled runs do not create attention. A new
admission keeps the previous occurrence until another result needs attention.
Snapshots include `attention: { id, kind, urgency, note } | null`.

Set `ai.streaming.attention.target(conversation)` (where the chat lives) to notify recipients through
`app().notifications` with `AiConversationNotification`: an in-app item whose
subject is `aiConversationSubject(conversationId)` (the app's unread feed and
badges), then web push after 15 seconds and email after 10 minutes, each only if
the item is still unread. Urgent attention waits 5 and 60 seconds. Each user's
notification level still applies. Opening the chat calls
`app().inApp.readSubject(aiConversationSubject(id), scope)`, which also cancels
the held push and email. The notice type is `ai.conversation`, so the app's
`notifications.types` config decides its channels, for example
`{ 'ai.conversation': ['inApp'] }` to keep chat notices in-app only.

```ts
ai: { streaming: { enabled: true, authorize, attention: {
	// Where the chat lives; may look things up. Return null to skip a conversation.
	target: async conversation => ({
		scope: { type: 'organization', id: String(conversation.scope) },
		href: `/chats/${conversation.id}`,
		context: { app: await appOf(conversation) },
	}),
} } }
```

With attention configured, agents get a `notify_user` tool. The AI calls it at
most once, before it finishes, with a one-sentence note, whether it needs input
(the kind becomes `input`) and `normal` or `urgent`. The notice is applied when
the run ends, so a run notifies once. The person who asked is the root request's
`metadata.requestedBy`, from `Agent.requesterId()`; shared conversations
override it with the acting user so the rest of the team is not pinged.

Trusted server workflows can call `conversations.requestAttention(conversationId,
{ id, kind: 'approval' | 'input', recipients, urgency?, note? })`. Repeating the
current key notifies nobody again. Reading a notification never grants an
approval or resumes execution. Delivery runs after commit; a rollback sends
nothing and a delivery failure is logged without undoing saved state.

## Browser computer tools

`computerTool` and the `Computer` type are exported from `@db3.ai/app/ai`.
Implement the SDK `Computer` contract in an application-owned browser adapter:
return PNG base64 from `screenshot()`, expose the matching viewport dimensions,
and delegate mouse, keyboard, scroll and drag actions to that isolated browser.
Add `computerTool({ name: 'computer', computer: adapter })` to the agent's tools
with its normal title/description metadata. The existing Agents SDK runs the
native computer-call/screenshot loop; do not create a second provider loop.
A compatible model such as `gpt-6-luna` can combine this tool with ordinary
function tools in the same run.

The application owns allocation, navigation restrictions, deadlines, recordings,
cleanup and evidence semantics. Provider-requested safety checks need explicit
handling: returning `false` only omits acknowledgement and does not stop the SDK
from executing input. Throw from `onSafetyCheck` when unattended execution must
stop for review. Native tool-action errors may return an empty screenshot through
the SDK; never treat the final model message alone as evidence of success.
Screenshot inputs and tool outputs can be retained in local AI request records;
apply the same access and retention rules as other private prompts. Resuming an
AI conversation does not restore its browser session. See
[OpenAI's computer-use guide](https://developers.openai.com/api/docs/guides/tools-computer-use)
for the provider contract.

## Coding agents

`codingTools(workspace)` returns the native Responses `shell` and `apply_patch`
tools plus Codex-style `update_plan` and `view_image`, and `running_command` for
long commands. `CODING_AGENT_INSTRUCTIONS` holds coding
instructions adapted from Codex (Apache-2.0), including a short review checklist
for visual work; append your workspace facts. A
`CodingWorkspace` runs a command and reads, writes or deletes files; paths are
validated and patches applied by the framework. Its `readImage(path, maxBytes)`
returns an image's bytes for `view_image`; the path may be absolute (a screenshot
outside the source), which reads nothing `run` could not already read.
`readImageThroughShell(workspace, path, maxBytes)` implements it with `run` and base64,
so a workspace needs no binary file operation; keep `maxBytes` within 3/4 of its output limit.

`maxOutputLength` (20,000 characters by default) caps each command's stdout and
stderr; a `shell` call may ask for less. When the model asks for more, output is
still cut at your limit, but the result repeats the call's own
`max_output_length`, because the Responses API refuses a result whose value
differs ("max_output_length in shell_call_output … and shell_call … do not match").

```ts
codingTools(workspace, { maxOutputLength: 50_000 });
```

`view_image` lets the model look at a screenshot it took. The image is scaled to
fit 2048px and sent as WebP in that turn only: the saved tool result is a JSON
note with the path and size, so history and replays never carry image data. `LocalCodingWorkspace` is
unsandboxed, for tests and trusted local work. Pass `signal: () => this.runSignal`
so Stop ends running commands. Saved calls replay as native items.

### Long commands, such as test suites

`shell` waits `checkInMs` (30 seconds by default) for each command. A command
still running then comes back to the model with its output so far, how long it
has run and how long it has been quiet, and keeps running. The model looks at that
and decides with `running_command` to wait again (`action: "wait"`, up to
`seconds`, returning as soon as the command ends) or to stop it (`action: "stop"`).
So a slow test run is the model's judgement call, not a fixed cut-off, and a
person's steering message reaches it at each check-in. `defaultTimeoutMs` (10
minutes) and `maxTimeoutMs` (30 minutes) remain the hard limits. Commands still
running when the turn ends are stopped: tools may define `close()`, which the
agent calls once when the run ends.

A workspace that calls `onOutput` streams output as it is printed. The model then
sees it at each check-in, and people see the latest lines live as `tool.progress`
of the `shell` call (`data.output` holds the last 4,000 characters, about every
two seconds). Live progress is never saved, and ordinary views get it only
through `ai.streaming.projectToolProgress`, which decides what people see (for
example only `shell` output, shortened); without it only admins see progress. A workspace that does not stream still works; output then arrives
when the command ends. `CODING_AGENT_INSTRUCTIONS` also asks the model to run
only the tests for what it changed while iterating, the whole suite once before
finishing, and to keep tests fast.

```ts
import { codingTools, type CodingWorkspace } from '@db3.ai/app/ai';

class ContainerWorkspace implements CodingWorkspace {
	/** Streams each piece of output as the container prints it. */
	async run(command: string, { timeoutMs, signal, onOutput }: Parameters<CodingWorkspace['run']>[1]) {
		const process = this.container.exec(['bash', '-lc', command], { timeoutMs, signal });
		process.stdout.on('data', chunk => onOutput?.({ stream: 'stdout', text: String(chunk) }));
		process.stderr.on('data', chunk => onOutput?.({ stream: 'stderr', text: String(chunk) }));
		return process.result();
	}
	// readFile, writeFile, deleteFile and readImage as before.
}

// In an agent: check in every 20 seconds and allow up to 15 minutes per command.
protected tools(): AgentTool[] {
	return codingTools(this.workspace, { signal: () => this.runSignal, checkInMs: 20_000, defaultTimeoutMs: 900_000 });
}
```

`app().ai.conversations.steer({ conversationId, message, files?, idempotencyKey })`
adds an authorized message, with optional media file ids, to a running turn before its next model call. It returns
`accepted: false` when idle; queue a followup then. Late messages become followups.

A message waits for the turn's next model call, which can be minutes away during a
long command. To send it now, call
`app().ai.conversations.interrupt({ conversationId })` after authorizing the sender.
The running turn stops its model call and tools (the run signal aborts), keeps its
saved work, settles its usage and ends with `run.error` code `agent_interrupted`;
its unread steering starts the next turn at once. It returns `interrupted: false`
when no turn is running or every message was already read. `onSteered(messages, how)`
tells an agent each message was `read` by the running turn or became a `followup`.

```ts
await app().ai.conversations.steer({ conversationId, message: 'Use the blue logo instead', idempotencyKey });
// The person pressed "Send now": stop the current step and start on the message.
await app().ai.conversations.interrupt({ conversationId });
```

## Agent skills

Skills are guides an agent reads only when a task needs them, in the open
[Agent Skills](https://agentskills.io) format that Claude and Codex also read: a
folder with a `SKILL.md` (frontmatter `name` and `description`, then
instructions) and optional `references/`, `scripts/` and `assets/`. Override
`skills()` to give an agent some. The instructions then list each skill's name and
description; the agent opens the rest itself.

```ts
import { Agent, builtInSkills, mergeSkills, type AgentSkill } from '@db3.ai/app/ai';

class SupportAgent extends Agent<SupportContext> {
	protected override async skills(): Promise<AgentSkill[]> {
		return mergeSkills(builtInSkills(), await this.organizationSkills());
	}
}
```

- A skill with `files` and no `path` is read through the `skill_open(name, file)`
  tool, which is added only when such a skill is listed.
- A coding agent reads skills with its shell instead. `installSkills(workspace,
  skills, '/workspace/.skills')` copies them read-only into the workspace through its
  own `run`, skips the copy when the same set is there, makes `scripts/` executable and
  returns the skills with their `SKILL.md` paths. `workspaceSkills(workspace)` finds the
  app's own skills in `.agents/skills/` and reports folders that break the format.
- `mergeSkills(builtIn, organisation, app)` keeps the most specific skill of each name.
- `parseSkill(text, folder)` and `skillFromFiles(folder, files)` check the format:
  a 1-64 character lowercase, hyphenated name that matches the folder and a
  description of up to 1,024 characters. Other frontmatter keys are ignored.

`builtInSkills()` returns the skills that ship with the framework: `db3-cloud`,
`db3-framework`, `db3-app-features`, `design-basics`, `design-direction`,
`landing-pages`, `dashboards`, `forms`, `charts`, and the design systems
`design-system-plain-css`, `design-system-tailwind`, `design-system-getdom`,
`design-system-shadcn-vue`, and `web-video` (converting a person's video for a
site, frames, playback checks). Their source is `packages/app/skills/<name>/`; after
changing one, run `npm run skills:build` to regenerate
`src/ai/skills/builtInSkills.generated.ts` (a test fails when it is stale).

## Past conversations and memory

Set `pastConversations = N` on an agent to connect its conversations:

- After each finished turn, a short structured call saves a `summary`, one emoji
  `icon` and a title (only while the title is still the first message). The
  model is `ai.config('ConversationSummary', ai.model)`. A failed summary is
  logged and never fails the turn. `onConversationSummarized(conversation)`
  runs after each save so the app can refresh open lists.
- The instructions list the N most recent related conversations by summary,
  and the agent gets `conversations_search` and `conversation_read` tools.
- Related means the same scope, user (or none), agent names and
  `conversationMetadata()`. Override `conversationFamily()` to change that.
- `app().ai.conversations.list(context, family, { search, before, limit })`
  lists a family for a UI, newest first. Each row needs the host's
  `conversation` view; pass the last row's `cursor` as `before` for the next page.
  `listConversations()` is the same without authorization, for trusted code.

Return a scope such as `project:<id>` from `memoryScope()` to give an agent
lasting notes in `ai_memories`, one per subject (4,000 characters at most).
Notes are listed in its instructions and changed with `memory_save`,
`memory_read` and `memory_delete`; `onMemoryChanged()` runs after a change.
People edit the same notes through `listMemories`, `saveMemory` and
`deleteMemory`. Register `AiMemory` in your models and generate a migration.

## Showing people what an agent made

An agent shows people things by linking them in its reply:
`[the booking flow](view:file/01J…)`. A view is a kind and an id, written and
read by `viewLink()` and `parseViewLink()` from `@db3.ai/app/views`, which is
safe to import in the browser. The chat turns these links into buttons that
open a viewer beside it; the agent never pastes the content again.

Return kinds from `views()` to turn this on. Each `AgentViewKind` adds a
section to the instructions and its own tools, and knows nothing about chat or
the other kinds. The framework provides one, `fileViewKind`:

```ts
protected override views(): AgentViewKind[] {
	return [fileViewKind({
		library: () => app().media.libraryFor({ scopeType: 'project', scopeId: this.projectId }),
		changed: async item => broadcastFileChanged(this.projectId, item),
	})];
}
```

It gives `file_write`, `file_read`, `file_list` and `file_delete` over a media
library: Markdown plans, single-page HTML prototypes, Mermaid (`.mmd`) or SVG
diagrams, CSV tables, JSON and text. Writing a path that exists stores a new
[version](../media/README.md#versions), so links keep working. Each version
records the chat and run that wrote it in its `meta` (`{ conversation, run }`,
from `writtenBy()`), so a file can lead back to its conversation. The newest 40
files and their links are listed in the instructions; files people uploaded to
the same library are listed too. Send the files with a
[download route](../apps/README.md#download-routes-one-way-files-go-out).

Other kinds, such as a preview of a website, a todo list or a connected
inbox, implement `AgentViewKind` the same way. The browser half is a
`ViewKind` from `@db3.ai/console`: `MarkdownView` renders the links,
`ViewPanel` shows the open view, and `fileViewKind({ url })` shows files.

## Images, embeddings and structured output

- `generateImage(input, { store })` returns image bytes and an optional app-owned
  storage reference. See [createHelpImage.ts](./examples/createHelpImage.ts).
- `generateEmbedding(text, model?, options?)` returns a vector, model and request
  ID. The app owns indexing, source revisions and authorized retrieval.
- `chunkEmbeddingText(text, { context })` prepares extracted text for the
  `text-embedding-3-small`/`large` models using their `cl100k_base` tokenizer.
  Documents that fit stay whole. Oversized documents split at headings,
  paragraphs, sentences or whitespace, retaining bounded source context,
  heading ancestry and up to 128 tokens of preceding overlap. Every complete
  input stays within 8,000 tokens by default, including those prefixes.
  Source offsets and exact text slices remain available for retrieval.
  This helper makes no provider calls and does not extract HTML or generate
  summaries. Context metadata is capped to leave room for source text.
- `generateStructured({ instructions, input, schemaName, schema })` returns
  locally validated `data`, text and tracking IDs. Schemas use Zod.

Agent instances expose these same methods. Calls made inside an executing tool
inherit the current conversation and parent request, including calls through
`app().ai`. Nested calls cannot carry a second independent usage charge.

See [prepareDocumentEmbeddings.ts](./examples/prepareDocumentEmbeddings.ts) for
preparing and embedding passages. Applications own atomic publication, retries,
source revision checks and permission-scoped retrieval. Keep the original
source and its identity so a matching passage can be read in its wider context.

## Conversations and request records

`AiConversation`, `AiMessage` and `AiRequest` are shipped ActiveRecord classes.
Extend them in your app and configure `ai.models` with the replacement
constructors. Replace the corresponding entries in your migration registry and
generate a migration. See [Conversation.ts](./examples/Conversation.ts).
Keep table names unless you also override the related model link fields.

`user` and `scope` store optional application identifiers. An app may replace
these fields with typed model links. `scopeField` adapts an existing logical
ownership field; calls using that adapter supply that field in logging options.

Use `agentConversationTimeline(messages, toolDefinitions, requests)` to rebuild
stream-compatible history after authorizing access. The formatter includes
diagnostic prompt items; filter those from ordinary user views. It supplies
data for your renderer, not a history endpoint or UI component.

Every provider attempt retains status, input, response, usage and timing.
`AiRequest.runCostSummary(id)` aggregates recursively linked provider work
without counting the root aggregate twice. Unknown usage and costs remain
unknown. When `unpricedRequestCount` is nonzero, `totalCostUSD` is only the known
subtotal. Price estimates are not invoices or a customer credit ledger.

Agent turns never fail over the shape of a provider's usage report. Token
details keep only their numeric counts (for example `cached_tokens`); nested
objects a newer model adds, such as `cache_write_tokens_details`, are dropped
before the Agents SDK validates the response.

Request persistence is enabled by default. Prompts, responses and tool results
may contain private information. Apply your app's access and retention policy.
`saveAiResponse: false` opts direct service calls out of record persistence.
OpenAI text requests set `store: false`; that does not disable local tracking or
all provider retention. Never expose provider credentials in client code.
If a pending embedding request cannot be saved, `generateEmbedding()` throws
`AIRequestTrackingError` before contacting the provider. Its `stage` identifies
the pending write and its `code` includes only recognized database lock codes;
the error deliberately omits the SQL exception because bindings may contain the
input text. This is separate from a provider rejection or a terminal usage-save
failure after provider execution.

## Charging agent runs to credits

Pass `credits: { bucket }` to bill agent runs through `app().billing.credits`. By default the
agent's scope is the billing owner (an organization, say), so give every agent a `scope`:

```ts
new App({ ai: { credits: { bucket: 'ai', maxPerRun: 2000 } }, billing: { provider: stripeBillingProvider() } });

await new StudioAgent({ user, scope: organization.id }).queue('Add a contact form.');
```

When a scope is not the payer, `wallet` maps it to an owner and wallet, such as a website paid by
its organization from that website's own credits:

```ts
credits: { bucket: 'ai', wallet: async scope => ({ ownerId: await organizationOf(scope), wallet: scope }) }
```

- A top-level run (`run`, `stream`, `queue`) starts only while `credits.canStart` is true:
  credits above 0, or a complimentary owner. Otherwise it throws `BillingCreditsExhaustedError`
  before any conversation or provider call, so a route can answer 402.
  Override `startsWithoutCredits()` to return true for a run that finishes work already
  started, such as cleanup after a run that used the last credits; it is still charged.
- Before every provider call the run **holds** what it has cost so far plus that call's worst case
  (its output ceiling, or 16,384 tokens), keyed `ai-run:<root request id>`. Parallel runs cannot
  then overspend the last credits, and a run stops with a `credits_exhausted` error event when
  its wallet cannot cover the next call. An app's own `providerBudget` replaces these holds.
- `maxPerRun` caps one run: each call's output ceiling is lowered to fit what is left, and a run
  that reached the cap stops with `AIAllowanceExceededError`.
- When the run completes, fails or is stopped, its provider cost (the whole request tree,
  sub-agents included) becomes credits through `credits.forCost`, settled with
  `credits.settle` under the same key, which ends the hold. A continued or retried run spends only
  the difference. The work already happened, so it is charged past zero.
- `run.completed` events and results carry the credits as `creditCost`.
- Spends are recorded under `creditSource()`: the agent name before its first dot
  (`studio.coding` is `studio`). Override it to name an app; return `null` for an agent that
  charges its own work, for example only when the outcome is the customer's.
- Nested agents and direct `ai.generate*` calls are not charged on their own; a nested agent's
  cost is part of its root run.

## Models and cost estimates

Select `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol` or `gpt-6-luna` through a per-call `model`
override or a named agent model in your app's AI config. Astra is intended for
the hardest tasks, Sol for demanding agent workflows, and Luna for focused,
high-volume work. OpenAI agents already use the Responses API required for
reasoning with tools. Preserve the workload's existing reasoning effort when
migrating. These models support `low` through `xhigh` in the framework;
GPT-6 Sol and Luna also support `none`, while GPT-6.1 Sol requires reasoning. Do not use `minimal`, or custom `temperature`, `top_p`
or log probabilities with reasoning enabled. Availability depends on the API
project. Validate output quality and latency on representative application
tasks before a production rollout.

The shared `AI_MODEL_PRICING` table was checked against
[OpenAI's API prices](https://developers.openai.com/api/docs/pricing) on
2026-09-25, with GPT-6.1 Sol added and verified on 2026-10-27.
Standard USD prices per million tokens are:

| Model | Input | Cache read | Cache write | Output |
| --- | ---: | ---: | ---: | ---: |
| `gpt-6-astra` | $10.00 | $1.00 | $12.50 | $50.00 |
| `gpt-6.1-sol` | $2.00 | $0.10 | $2.50 | $10.00 |
| `gpt-6-sol` | $2.00 | $0.20 | $2.50 | $10.00 |
| `gpt-6-luna` | $0.10 | $0.01 | $0.125 | $0.50 |
| `gpt-5.6-sol` | $4.00 | $0.40 | $5.00 | $20.00 |
| `gpt-5.6-terra` | $2.00 | $0.20 | $2.50 | $12.00 |
| `gpt-5.6-luna` | $0.20 | $0.02 | $0.25 | $1.20 |

For these models, a request above 272,000 input tokens costs 2x all input
rates and 1.5x output rates for the full request. Agent runs calculate this
per provider request, so several short turns do not trigger the higher rates
merely because their combined usage exceeds the threshold. GPT-5.6 Sol's published
promotional rates are available at least through 2026-11-21; recheck the rate
card when that period ends rather than assuming a future price.

Direct OpenAI text and agent requests default to Standard processing. Pass
`serviceTier: 'flex'` to `generateText`, `generateTextWithResponse` or
`generateStructured`, or override `protected readonly serviceTier: AIServiceTier = 'flex'`
on an `Agent` subclass (import the type from `@db3.ai/app/ai`). The property
defaults to `'default'`; queued runs preserve the selected tier. Streaming and
tool turns use the same tier. Separate calls inside tools do not inherit it.
Nondefault tiers require an entirely OpenAI provider chain.

For supported models, Flex token rates are half Standard and Fast/Priority
rates are twice Standard. GPT-6.2 Astra and Sol do not have a Flex rate card.
Ultrafast is 6x Standard for GPT-6 Astra and GPT-6.1 Sol. For GPT-6.2 Astra
and Sol it is 3x Standard through February 28, 2027, then 6x from March 1,
2027 (Pacific time). Cache writes with a reported 12-hour lifetime use 2.5x
the uncached input rate; 30-minute writes use 1.25x. Costs use each response's reported tier and model;
unconfirmed nonstandard tiers or missing tier rate cards remain unpriced.
Hosted-tool fees are unchanged. Estimates exclude regional surcharges. OpenRouter and xAI
use their provider-reported billed costs. Updates affect new estimates and
new request records; they do not rewrite stored costs or change app model defaults.

The default `gpt-4.1-mini` model and its dated snapshots also have a rate card:
$0.40 input, $0.10 cached input and $1.60 output per million tokens, verified
against [the model documentation](https://developers.openai.com/api/docs/models/gpt-4.1-mini)
on 2026-10-01. This estimate supports small browser agents such as Cloud's
AI Test Engineer; interrupted requests with missing usage remain unpriced.

Image pricing includes `gpt-image-2.5-flare` and `gpt-image-2`: $5 text input,
$1.25 cached text input, $8 image input, $2 cached image input and $30 image
output per million tokens. Dated Flare snapshots resolve to the same rate card.
The models can consume different token counts at the same size and quality;
image costs use actual reported usage, not fixed per-image estimates. Apps
select Flare through `ImageGeneration` or a per-call `model` override.

## Providers and failover

Configure `ai.provider` with one provider, an ordered list or an ordered record
of provider/model pairs. Registered providers are OpenAI, OpenRouter, Groq, xAI
and DeepSeek. Provider keys, base URLs and model defaults use their corresponding
server environment variables. Calls and agent subclasses can select a chain.

Text and structured output require the Responses API. Agents also support the
registered Chat Completions providers. Images and embeddings currently use the
OpenAI adapter and do not fail over. Other protocols need a driver implementation.

Transient network, rate-limit, quota and server failures can advance to another
provider. Authentication and request validation failures do not. Agent failover
stops once the SDK emits an event, avoiding automatic replay of tool effects.
A provider request fails only if it gets stuck. One timer runs while waiting on
the provider and resets when the response starts and on every chunk, so an active
stream can run for any length of time. If nothing arrives for `ai.timeoutMs`
(4 minutes by default) the request fails with an `AIProviderTimeoutError`, code
`ai_provider_inactivity_timeout`, and logs `ai-provider:timeout`. Node's `fetch`
has its own 5 minute limits, so a longer value needs a custom `ai.fetch`.

Queue retries see a retryable `AIProviderRetryError` carrying the timeout's message.
After streamed output it becomes a terminal `AIProviderStoppedError` with the same
message and `providerCode`, because replaying the turn could repeat completed work.
Recovery-probe leases cover this timeout.
SDK automatic retries remain off; existing bounded retry,
deferral and provider-stop rules still apply. This option does not add durable
checkpoints or guarantee multi-hour recovery. A partial stream or exhausted
retry window can still fail; test locally before enabling workflows.

The SQL-backed `AIRateLimiter` coordinates provider capacity across workers.
Agents reserve capacity for each SDK HTTP request and record response headers
before consuming the stream. Reservations are released before tools execute,
so a tool can call the same model without waiting on its own parent agent.
Transport failures also release reservations; later model turns reserve again.

Bucket observation and reservation release are best-effort bookkeeping after
provider work when they run as autocommit writes. Recognized SQL deadlocks and
lock timeouts retry the same write up to three times, with 25 ms and 50 ms
pauses; this never repeats the provider call or changes its saved outcome,
usage or cost. Three attempts limit the number of writes, not total elapsed
time: each attempt still uses the database session's lock-wait timeout.
Release uses a conditional database update and only then marks the lease
released in memory. Reusing a lease can therefore retry a failed release, while
an already released or deleted row remains an idempotent success.

A caller-owned transaction gets one attempt. Any bookkeeping or cleanup error
propagates unchanged to that transaction's owner, and the limiter performs no
further writes in the failed transaction. InnoDB can roll back the entire
transaction on a deadlock, including earlier request/usage writes; swallowing
that error would falsely imply a successful commit. Keep paid provider calls
outside retryable database transactions. The limiter does not retry the whole
transaction or replay a provider request.

If an autocommit observation or release still fails, the original provider
result or error continues. The previous database capacity remains in force,
and an unreleased reservation stops counting at its existing ten-minute expiry.
Global cleanup remains best effort outside caller-owned transactions and may
be retried by application maintenance policy. Structured warnings identify
`bucket:observe`, `reservation:release` or `reservation:cleanup`, with allowlisted
SQL lock codes, attempt count, recovery state, whether the caller transaction
failed, coordination/request IDs and expiry. They omit SQL, bindings, exception
messages, prompts and responses. Monitor these warnings to investigate recurring
contention; preserving the provider outcome does not establish its lock holder.

Flare image buckets use a local fallback of 100 requests per minute when
response headers omit capacity (OpenAI image responses send token limits only).
This is an admission policy below the account's 250 images/minute tier, not an
assertion about the tier itself; provider 429s still defer the job. Observed headers remain authoritative.
An image attempt deferred before provider execution is finalized in the audit
trail rather than left pending. Queue owners retain durable waiting state separately.
Ordinary direct text, image and embedding HTTP rejections throw `AIRequestError`
with `code`, `status` and `requestId` when supplied; missing fields remain `null`.
These identifiers exclude the provider payload and inputs. Known quota codes
(`insufficient_quota`, `billing_hard_limit_reached`) and explicit “no credits
remaining” responses throw `AIProviderStoppedError`, including code-less HTTP
429 responses. They stop only the affected request. Ordinary throttling still
raises `AIRateLimitDeferredError`. Configured failover can try another provider
before an agent emits output; it does not create a shared account block.
Capacity deferrals integrate with queue retries. The `allowance` hook
checks application budgets separately. Override `usageCharge()` and
`settleUsage()` in an agent when your app needs an idempotent commercial ledger.

## Stopping one conversation

Configure `ai.streaming.authorizeStop` independently of read permission. The
HTTP route supplies trusted user/scope identity and calls:

```ts
await app().ai.conversations.stop(actor, { conversationId });
```

Stop resolves the current turn under the conversation lock and cancels queued
inputs too, so waiting input cannot restart work immediately. Repeated stop is
safe. Saved messages/results remain; the root uses `failed` with
`errorCode: agent_cancelled`. Unsaved text deltas are transient. A new intentional
send can start another turn. Stop does not undo completed external effects.

Local execution is notified after commit. Remote workers check the writer fence
at saved-output boundaries and every five seconds during silent provider/tool waits.
This interval controls cancellation responsiveness, not the maximum run duration;
provider and tool deadlines remain independent. A saved-output checkpoint checks
before writing even when the next poll is not due.
Only active workers check; idle conversations do not poll. Provider calls use the
abort signal, and tools cooperate with cancellation. Queue claims fence stale
writers. Custom retained-job adapters can report cancelled/blocked outcomes with
`conversations.settleQueuedStop(rootId, message, status)`.

Browser handles call `conversation.stop()` using the conversation ID alone, then
refresh saved state. Navigation/disposal merely detaches the viewer.

## Provider failures and bounded retries

Provider failures are local to the request or agent run. There is no persistent
account outage guard, fifteen-minute failure deadline, or operator reset. Old
account-admission rows are ignored; removing this policy requires no migration.
Capacity rate limits, application allowances and usage accounting still apply.

`AIProviderTransport` retains safe HTTP/SSE diagnostics for the resolved request.
Quota errors terminate that run with `AIProviderStoppedError` (`stopStage: quota`).
Transient transport/408/5xx errors use `AIProviderRetryError`; ordinary queue
retries consume the configured job attempt budget. They do not defer forever or
block later requests using the same credential. Independent requests may still
fail if the provider itself remains unavailable or out of credit.

After completed model/tool turns, the SDK can retry only the current model
request, at most eight times, with bounded exponential delays from 1 to 30
seconds (or a bounded provider retry hint). It retains completed tools and exact
input. Each request reacquires normal capacity. Cancellation, quota, stateful
requests, and output from the current request veto recovery. A transient failure
after streamed output terminates that run (`stopStage: stream-output`) to avoid
replaying tools. Saved history and usage remain. These are bounded in-process
retries, not a promise of exactly-once external side effects after a worker crash.

`generateEmbedding(..., { retainResult: true })` opts into retaining the completed
vector in the existing request response. Applications may use this for partial
workflow resume after authorizing scope and matching the exact full input/model.
Default audits still keep dimensions only. Retention/access remain app policy.
No new tables or migrations are required by this change.

## Verification

### Maintenance map

- `Ai.ts`: direct provider requests, allowance hooks and tracking lifecycle.
- `Agent.ts`: conversational runs, tool events, provider attempts, queue setup
  and application extension hooks.
- `contracts/`: shared service, agent, event, provider and limiter contracts.
- `AgentHistory.ts`: transport-independent timeline reconstruction.
- `toolHelpers.ts`: typed context access, progress, errors and model attachments.
- `AgentRunJob.ts` and `registry.ts`: validation and durable reconstruction;
  applications register their own classes and model identities.
- `AiConversation.ts`, `AiMessage.ts`, `AiRequest.ts`: extensible record models.
- `AIRateLimiter.ts`, `AIProviders.ts`, `AIFailover.ts` and `OpenAIQuotaRetry.ts`:
  provider capacity, selection and retry behavior.

Keep application-specific context, authorization, billing, prompts and storage
placement in application subclasses or adapters. Shared tool helpers preserve
the application's context type; applications need not copy their implementations.

The pinned Agents SDK currently needs `sdkNodeCompatibility.d.ts` for strict
Node declaration checking. It describes the SDK emitter through its own event
contract and does not replace runtime code or augment Node globally. Staging
ships that declaration and rewrites its reference to the installed location.
Remove the shim when the unmodified SDK passes the packed consumer with
`skipLibCheck: false`; do not disable the check to upgrade the dependency.

Framework maintainers run `npm run test:service --workspace @db3.ai/app -- ai`.
Tests use real App, SDK, SQL and Storage with synthetic provider responses. The
integration suite covers tools, history, ownership, queue reconstruction, nested
request parentage, failover, image storage, embeddings and structured output.
Limiter contention tests use disposable MariaDB and independent persisted-state
reads to verify deadlock recovery, retry exhaustion, cleanup and preservation of
provider success, rejection, deferral and transport failure. A real ambient
deadlock regression also verifies rollback of an earlier caller write, error
propagation and the absence of follow-up limiter queries in that transaction.
The package is also installed and type-checked in an independent consumer.
`tests/agentAdmission.integration.test.ts` checks acknowledged job IDs, duplicate
submissions and execution-before-acknowledgement against SQL and Redis. Set
`QUEUE_REDIS_URL` to an isolated Redis instance and `TEST_REDIS_REQUIRED=1` for
the combined driver gate; required Redis infrastructure must not be skipped.

Installed app developers run their own tests using a disposable database and
an injected `ai.fetch`. No live key is needed for simulated provider tests.
See the [AI guides](https://db3.ai/docs/ai) for app-focused examples.

The SSE observer recognizes successful completion only after an explicit
`response.completed` event or compatible `[DONE]` marker, a complete event
boundary and clean body EOF. It joins multiline `data` fields and supports LF,
CR and CRLF across arbitrary UTF-8 byte fragments while forwarding original
bytes unchanged. Malformed JSON, uncertain UTF-8, oversized events, incomplete
EOF and cancellation do not reset the request's retry backoff. Retained lines
and events are limited to one MiB of decoded characters; oversized events are
discarded only by the observer until their blank boundary. Recognized quota
and transient errors terminate that request's stream with typed diagnostics.

### Queued tool continuation

A queued retry restores the current run's persisted tools and results after its
original task input. The earlier-conversation history limit (`maxPreviousMessages`)
does not truncate that run's research, and never keeps a tool result without its call. Completed tools are supplied as history, not executed again.
Applications can override `recoverQueuedToolCall(message, rootRequest)` to resolve
an interrupted tool against a durable operation and return its final tool result.
The runtime persists that result under the original call id before contacting the
model. Returning `undefined` retains the normal interrupted-tool error; arbitrary
side effects are never replayed automatically. Recovery runs before model capacity
admission. The application must validate operation ownership and await or recover
only work it can safely identify. This is history continuation, not a guarantee
that an external provider side effect occurs exactly once.

## Cumulative provider budgets

`AIOptions.providerBudget`: hold per HTTP call (SDK turns/retries/
fallbacks, responses/images/embeddings). Trusted owner/endpoint/JSON input.
Throw to deny. Holds lower output caps/add deadlines; timeout/cancellation
apply. Compaction may reject output caps.

`settle`: JSON/terminal SSE and failed usage; bytes/backpressure stay.
Finalize holds idempotently; release confirmed unused capacity, reconcile
uncertainty (cancel/network/no terminal). Settlement failure retains output,
original errors and pending holds; safe `provider-budget:settle-deferred` warns.
Keep tracking/publication, without paid replay. Never bill estimates or hold
SQL transactions during calls.

`npm test -w @db3.ai/app -- src/ai/tests/providerBudgetFetch.test.ts`; also AI suite.
