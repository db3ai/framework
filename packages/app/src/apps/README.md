# Sub apps: add a folder, then install

Put a cohesive feature in `apps/{id}/` inside the main app. DB3 discovers
its root `manifest.json` without importing its code. Install it from the Starter's
Apps screen or the CLI. There are no per-sub-app imports, model lists, navigation
registrations or CSS source directives to edit.

**Words.** The **main app** is the program you run: `new App()`, reached anywhere as
`app()`. A **sub app** is an `apps/<id>/` folder inside it: a whole product with its own
models, routes and screens, built like the main app, whose root class extends `SubApp`.
A **service** is a smaller piece inside a sub app (`apps/<id>/services/<name>/`).

Start locally and extract the folder into an independent npm package when it
needs reuse or independent releases. General-purpose libraries still belong in
`packages/`. A sub app shares the main app's runtime, database and authentication.

The documentation generator and packed Create test share the Hello fragments in
`examples/helloGuideSamples.ts`, allowing an independent public checkout to verify
the exact copyable tutorial code.

## Local structure

The runnable Social example is `apps/starter/apps/social` in this repository:

```text
apps/social/
	manifest.json
	App.ts
	database/
		migrations/20260926000100_social_opportunities.mjs
		schema.snapshot.json
	server/
		models/SocialOpportunity.ts
		routes.ts
	client/
		index.ts
		SocialApp.vue
	shared/                         # optional browser-safe contracts
	package.json                    # optional until packaging
```

The folder name is the official identifier: `social`. The root manifest describes
public metadata, icon, default navigation and dependencies. It need not repeat the id;
if present, `id` must agree with the folder name.

```json
{
	"name": "Social",
	"version": "0.1.0",
	"icon": "◎",
	"description": "Study discussions and save opportunities to contribute.",
	"apiVersion": 1,
	"navigation": [
		{ "id": "opportunities", "label": "Opportunities", "path": "" },
		{ "id": "about", "label": "About", "path": "about" }
	]
}
```

`App.ts` default-exports the public service. It can expose subservices as the app
grows. Extend `SubApp`, not the main app's framework `App`:

```ts
import { SubApp } from '@db3.ai/app/apps';
import { SocialOpportunity } from './server/models/SocialOpportunity.js';
import { socialRoutes } from './server/routes.js';

/** Public Social service; the framework supplies the main app. */
export default class App extends SubApp {
	static override models = [SocialOpportunity];
	static override routes = socialRoutes;

	/** Returns discussions owned by an already authenticated caller. */
	async list(ownerId: string) {
		return (await SocialOpportunity.where('owner', ownerId).all()).map(record => record.toJSON());
	}
}
```

Static navigation can stay in JSON so a visual tool can inspect an uninstalled app
without executing its server code. Apps that need live counts, permission-aware
links or status information provide `navigation(context)` on their root service.
`client/index.ts` default-exports its browser component.
The main app supplies an app-relative `path` prop; Social handles its own About view.
Backend-only apps may omit `client/`. Do not put secrets in the manifest.

## Contributions from enabled apps

The registry owns the loop; each app owns the data it contributes. Navigation is
the first typed contribution. The manifest remains public, inspectable metadata;
`apps.describe()` never invokes viewer-specific providers.

```ts
import type { AppNavigation, AppNavigationContext } from '@db3.ai/app/apps';

// Inside the root App class:
/** Returns links and counts scoped to the already authenticated viewer. */
override async navigation(context: AppNavigationContext): Promise<AppNavigation> {
	const count = await SocialOpportunity.where({ owner: context.actor.id, status: 'saved' }).count();
	const badge = { count, label: `${count} saved opportunities` };
	return {
		badge,
		description: count ? 'Ready to review' : 'All caught up',
		items: [
			{ id: 'opportunities', label: 'Opportunities', path: '', badge },
			{ id: 'about', label: 'About Social', path: 'about' },
		],
	};
}
```

The main app authenticates the request, then calls:

```ts
const navigation = await application.apps.navigation({ actor: { id: verifiedUser.id } });
// { apps: [{ appId, name, icon, items, badge?, description? }], unavailable: [] }
```

Only booted, enabled apps participate. Providers receive a frozen request context
and the main app's database scope. An optional `organisationId` must already be authorized
by the main app; sub apps still enforce their own permissions. Never accept the actor from
query parameters or cache a viewer's data on the shared service instance.

- No override, or `undefined`: use manifest navigation, defaulting to no sublinks.
- An object: replace the manifest links with the current contribution.
- `null`: hide this app's navigation for this viewer.
- A failure or invalid result: omit only that app, include its id in `unavailable`,
  and log the server error. Do not fall back to links that a permission-aware
  provider may have intended to hide. No error details enter the browser payload.

Items have a stable `id`, text `label`, and safe app-relative `path`. Optional
`description` text and `{ count, label }` badges work on both apps and sublinks.
Counts are non-negative integers and badge labels provide accessible context.
The framework copies only declared display fields. App identity, name and icon
come from the registry. Navigation visibility does not authorize API access.

Starter exposes this through authenticated `GET /api/app-navigation` with
`Cache-Control: no-store`. Its generic menu renders the response, refreshes after
installation actions, when the window regains focus, and when an app component
emits `navigation-changed`. It also offers manual refresh. Social emits that event
after saves and status changes, so the badge updates without remounting the app.
There is no background polling or push transport in this initial contract.

Navigation requests participate in lifecycle draining automatically. Providers run
concurrently and the registry waits for them all; providers should use bounded
database/network operations. Programmatic `defineSubApp` compositions can supply
`navigation(context, service)` with the same return contract. Further contribution
types can follow this pattern when there is a concrete consumer.

## Plugins: sub apps each organization activates

A sub app without a `plugin` block is always active once installed, like the core sub apps
a main app ships with. A **plugin** is a sub app that people also **activate** and
**deactivate** for one scope, such as an organization or a hosted app, like extensions in
VS Code. Three words, three levels:

| Word | Who | Covers |
| --- | --- | --- |
| install / uninstall | developer or CLI, processes stopped | code and tables arrive in, or leave, the main app |
| enable / disable | developer, `apps.manage()` | the sub app runs, or not, for the whole main app |
| activate / deactivate | a person, at runtime | the plugin works, or not, for one organization or hosted app |

```json
{
	"name": "AI security",
	"version": "0.1.0",
	"requires": { "security_monitor": 1 },
	"plugin": { "scope": "app", "default": "off" }
}
```

- `scope` names what one activation covers and the route parameter that carries it. Every
  route of the plugin must have it (`/apps/:app/review`), or the manifest is refused.
- `default: "on"` keeps it active until someone deactivates it; `off`, the default, the reverse.
- A required plugin must be active first, and cannot be deactivated while a plugin that needs
  it is active anywhere inside its scope. A default-on plugin may only require plugins of its
  own scope.
- Overlapping calls change an activation once, and only that call runs the hook and the event.
  If the hook or a `PluginChanged` listener fails, the activation goes back and the error is
  thrown, so a retry runs them again.

`app().apps.plugins` holds the activations. The `db3_plugin_activations` table, created with
the first sub app install, keeps a row only once someone has changed one, so every process
agrees and a page refresh reads the same state.

```ts
const plugins = app().apps.plugins;
// A hosted app sits inside an organization, so an organization plugin answers inside it.
plugins.parent('app', async id => ({ type: 'organization', id: await organizationOf(id) }));

await plugins.activate('security_ai', { type: 'app', id: appId }, actor);
await plugins.isActive('security_ai', { type: 'app', id: appId }); // true
await plugins.list({ type: 'app', id: appId }); // every plugin that reaches this app, with its state
await plugins.deactivate('security_ai', { type: 'app', id: appId }, actor);
```

The route adapter and the MCP server answer a plugin's routes only where its scope parameter
names a scope it is active for; elsewhere they answer 404 like a missing sub app. Main apps
check their own channels with `plugins.allows(appId, params)`.

Activation knows nothing of billing. After a change it runs the plugin's `activated(scope)` or
`deactivated(scope)` and dispatches `PluginChanged { appId, scope, active, actorId }`. So either
a parent sub app listens for the event and starts or stops a charge, or the plugin calls a
billing service through its contract from its own hooks. Either may refuse an activation
before anything is saved: the main app with `plugins.check(request => …)`, the plugin by
throwing an `AppRouteError` from `activating(scope)`. Deactivating keeps the plugin's data.

## Use the Starter

Use Node 24 and MariaDB. Configure its `.env` using the Starter guide. Set
`APP_ADMIN_EMAIL` to the account allowed to manage apps, then:

```sh
npm run db:migrate
npm run dev
```

Sign in with that account, open **Apps**, and click **Install** on Social. Its
migrations run, the service starts, and its navigation becomes available. Save a
discussion, mark it answered and reload. Social is a private bookmark/review
example; it does not search social platforms or post replies.

Alternatively, with runtimes stopped:

```sh
npm run db3 -- apps:list
npm run db3 -- apps:install social
```

Adding another folder makes it discoverable on the next catalog read. Vite's
development plugin refreshes browser entries when manifests are added or removed.
Production browser bundles still need rebuilding when code is added or removed.
Changing an existing app's code/version requires restarting its server processes;
this implementation does not replace loaded JavaScript modules in place.

## One-time main app integration

Starter already includes this wiring. A custom main app sets its root directory,
boots apps before serving requests, mounts the authenticated adapter and exposes
the catalog. Omitting `apps` enables discovery; `apps: {}` opts out. An explicit
`defineSubApp` map remains available for tests and unusual compositions.

```ts
const application = new App({ directory: new URL('../', import.meta.url) });
await application.apps.boot();
```

For Vite frontends, add `appsPlugin()` from `@db3.ai/app/apps/vite` once. Import
client entries from `virtual:db3/apps`. The plugin generates lazy imports and
Tailwind sources for local and npm apps; server entries never enter that graph.
The Starter ships the virtual-module declaration and `AppWorkspace.vue`, which
renders the catalog, icons, sublinks and administrator actions. Other frontends
can render the same contracts using their own router.

`writeAppTypes(mainAppDirectory)` generates `.db3/apps.d.ts` without executing app
code. Include it in the main app's TypeScript configuration. Starter runs it before
type checking; Vite also runs it during development/build. Generated declarations
make direct access optional and typed:

```ts
import { app } from '@db3.ai/app/server';

const social = app().social;
if (social) await social.list(verifiedUserId);
```

`application.apps.get('social')` also supports runtime discovery. Framework service names,
registry names, prototype names and `db3`/`db3_` are reserved. Collisions fail before
app code loads. Identifiers start with a lowercase letter and contain at most 40
lowercase letters, digits or underscores.

A manifest can declare `requires: { crm: 1 }` and `optional: { social: 1 }`. Values
are exact public API generations, matching `apiVersion` (default 1). Required apps
must be enabled first. Missing optional apps are allowed; installed incompatible
contracts and cycles are rejected. Consume another app's public service, not its
internal models. Startup runs in dependency order.

### Contracts make the boundary visible

Give an app that others use a `contract` in its manifest: the one file other apps
may import from it.

```json
{ "name": "Machines", "version": "1.0.0", "apiVersion": 1, "contract": "contract.ts" }
```

```ts
// apps/machines/contract.ts: what Machines promises, and nothing else
export default interface Machines {
	online(machine: string): Promise<boolean>;
}
```

`App.ts` declares `implements Machines`, so the compiler keeps service and contract
in step. Generated types then describe `app().machines` by the contract, not the
class, so callers see only what it promises. Bump `apiVersion` when the contract
changes incompatibly.

`db3 apps:check` reads every local app's imports, without loading any code, and
fails when an app imports another app's files other than its contract, imports a
contract of an app missing from its `requires` or `optional`, or names a contract
file that does not exist. Add it to the project's `check` script so CI keeps the
boundaries; `--json` prints the report with each app's contract and dependencies.

### Services inside an app

An app is a whole product inside your application, such as a CRM. A large app can
split its lower-level pieces into services: one folder each under the app's
`services/`, with a `contract.ts` whose default export is the interface the
service implements.

```text
apps/cloud/
	App.ts                      builds the services
	services/
		access/
			contract.ts         the only file the rest of the app may import
			Sessions.ts
			models/Session.ts
```

`db3 apps:check` holds these boundaries too. Code outside a service may import
only its `contract.ts`. The app's entry file, which builds the services, and
files under a `tests` folder may import a service's other files. A service
folder without a `contract.ts` fails the check.

### Keeping ARCHITECTURE.md in step

The folders are the structure: an app is `apps/<app>/`, a service is
`apps/<app>/services/<service>/`, and each one's `contract.ts` is what others may
use. A project that describes itself in a root `ARCHITECTURE.md`, for people and
AI agents, keeps the structure it was written against in a comment at the end:

```text
<!-- apps:structure
cloud (contract)
cloud/access
flows uses cloud
-->
```

When an app, a service, a contract or a dependency is added or removed,
`db3 apps:check` fails and lists what changed. Whoever made the change, person
or agent, updates the document's diagram and text, then runs
`db3 apps:check --accept` to record the new structure. A project without the
file is not checked.

## Describe routes once: checks, docs and AI tools

A route can say what it does, how much it can change and what it accepts. The
router checks the input before `handle` runs, and the same description becomes
the app's API reference and the tools an AI agent can call, so people, scripts
and agents use one API and its docs can't drift from it.

```ts
import { z } from 'zod';

export const noteRoutes: AppRoute<App>[] = [
	{
		method: 'POST', path: '/teams/:team/notes', status: 201,
		summary: 'Adds a note to the team.',
		risk: 'change',
		input: { body: z.object({ text: z.string().min(1).max(200) }) },
		handle: ({ service, actor, params, body }) => service.add(actor.id, params.team!, body as { text: string }),
	},
];
```

- `summary` is one sentence: the route's line in the reference and its tool's description.
- Throw `AppRouteError(status, message)` for an expected refusal; the person sees `{ message }`.
  Add `{ code }` for a reason every screen answers the same way, such as
  `new AppRouteError(402, 'Set up billing to start building.', { code: 'billing_required' })`,
  which answers `{ message, code }` so one client handler can open a billing dialog.
- `risk` is `read`, `private` (people's data or secrets), `change`, `risky` (costs
  money, interrupts a service, opens access) or `destructive`. `APP_ROUTE_RISKS`
  says what each means.
- `input` holds zod schemas for `params`, `query` and `body`. A request that does
  not match is refused with 400 and `{ message }` naming the field, such as
  `body.text: Too small`, and the handler receives the parsed values, with
  defaults and coercions applied. Routes without `input` receive the raw request.

The generators read the same table the router serves, `application.apps.routes()`:

```ts
import { appOpenApi, appReference, appTools } from '@db3.ai/app/apps';
import { registerAppMcp } from '@db3.ai/app/apps/fastify';

const tools = appTools(application.apps.routes(), { fixed: ['team'] });
const spec = appOpenApi(application.apps.routes(), { info: { title: 'Notes API', version: '1' }, tools });
server.get('/api/openapi.json', async () => spec);
server.get('/api/reference.md', async (_request, reply) => reply.type('text/markdown').send(appReference(spec)));
registerAppMcp(server, application.apps, {
	serverInfo: { name: 'notes', title: 'Notes', version: '1' }, origin: config.origin, tools,
	authorize: async request => ({ actor: { id: await userFromKey(request.headers.authorization) }, params: { team: await teamOfKey(request.headers.authorization) } }),
});
```

- `appOpenApi` makes an OpenAPI 3.1 document: every route with its summary,
  `x-db3-risk`, `x-db3-tool`, parameters and body schema. Upload operations
  include `x-db3-upload` with the route's `accept` extensions and `maxBytes`
  limit so a file chooser can use the same policy as the server.
- `appReference` renders that document as Markdown tables, one per section, for
  people and agents alike.
- `appTools` offers described routes of the allowed risks, `read` by default, as
  tools. A tool is named from its path's fixed words, and other methods start with
  theirs: `GET /teams/:team/notes` is `notes` and the route above is `post_notes`.
  Parameters in `fixed` come from the agent's sign-in instead of its arguments.
  Read tools take `query`; others take `body` and `reason`, which reaches the route
  as `actor.reason`.
- `registerAppMcp` serves the tools as an MCP server (Streamable HTTP, stateless).
  Each call runs the route through the same input checks as HTTP, for the actor
  `authorize` returns. Refuse cookies there: an agent signs in with a key. Calls
  from another site's pages (any other `Origin`) are refused. `AppRouteError`
  messages come back as tool errors the agent can read. Tools are fixed when it is
  registered; register it after the apps it serves have booted.
- `callAppTool` runs one tool for an AI caller, as the MCP server does: the caller's
  `params` fill the fixed path parameters, the rest come from the agent's arguments,
  and an `AppRouteError` comes back as `{ text, refused: true }`.

An app's own AI gets the same routes as `Agent` tools with `appAgentTools` from
`@db3.ai/app/ai`. Fix the parameters that bound what it may reach, and fill them
from the agent's context:

```ts
import { appAgentTools } from '@db3.ai/app/ai';

protected tools() {
	const routes = appTools(app().apps.routes(), { fixed: ['team'], include: ({ appId }) => appId === 'notes' });
	return appAgentTools(app().apps, routes, { actor: { id: this.context.user, via: 'agent' }, params: { team: this.context.team } });
}
```

### Guards: one set of rules for every caller

A host can add a rule that every route call passes before it runs, whoever makes it:
a browser, a CLI key, an MCP client, an app's own agent (`appAgentTools`) or a
resumable upload. Put a rule that depends on who is calling here, such as "an AI
agent may only change its own project", instead of in each route or in a separate
API for agents. The guard sees the route (with its `risk`), the actor the sign-in
returned and the path parameters; throw `AppRouteError` to refuse, and its message
reaches the caller as any refusal does.

```ts
import { AppRouteError } from '@db3.ai/app/apps';

// Keys made for an AI carry { agent: true, team } on their actor (set by your sign-in).
application.apps.guard(({ route, actor, params }) => {
	if (!actor.agent) return;
	if (actor.team && params.team && params.team !== actor.team) throw new AppRouteError(403, 'This key works only in its own team.');
	if (route.risk === 'risky' || route.risk === 'destructive') throw new AppRouteError(403, 'A person does this: ask them to.');
});
```

`guard()` returns a function that removes the rule. Rules run in the order they were
added, after sign-in and plugin activation and before the input check.

### Approvals: calls that wait for a person

A guard can also say "not without a person" by throwing `AppRouteNeedsApproval`
with the scope whose people may decide (an organization, a team). The call is
not refused: the router keeps it, as it was made, and answers `202` with the
approval; an AI tool gets its id and is told to wait. A person approves or
declines it, and approving runs the same call **as that person**, through every
guard and input check, as if they had made it:

```ts
import { AppRouteNeedsApproval } from '@db3.ai/app/apps';

app.apps.guard(({ route, actor, params }) => {
	if (actor.agent && route.risk === 'risky') throw new AppRouteNeedsApproval('Restarting needs a person.', params.team!);
});

// The host's own routes or pages, with its own permission checks:
await app.apps.approvals.list(team);                       // waiting calls, newest first
await app.apps.approvals.decide(team, id, actor, true);    // runs it as actor; false declines
app.apps.approvals.onRequested(approval => showCard(approval)); // where the AI is working
app.apps.approvals.onDecided(approval => tellTheAi(approval));
```

Guards also see the call's JSON `body`, so a rule can ask only when the call
would cost money. To let the person pick something else first, such as a
cheaper size, pass the choices; the caller's value starts picked, and the person
may change it only to an offered option:

```ts
app.apps.guard(({ route, actor, params, body }) => {
	if (actor.agent && route.path.endsWith('/servers')) throw new AppRouteNeedsApproval('A server costs money every month.', params.team!, [
		{ field: 'size', label: 'Server size', options: [
			{ value: 'small', label: '1 CPU, 2 GB', detail: '$12 a month' },
			{ value: 'medium', label: '2 CPU, 4 GB', detail: '$24 a month' },
		] },
	]);
});

await app.apps.approvals.decide(team, id, actor, true, { size: 'small' }); // runs with the person's pick
```

The answer (or refusal) is kept on the approval, and each is decided once, even
when two people press at the same time. Calls that carry a file or a secret
(`upload`, `download`, `secretInput` routes) can't wait, so they are refused with
the guard's message instead.

### Upload routes: one way files come in

A route with `upload` takes one file instead of JSON. Every upload in a db3 app
goes through it, so each file is checked the same way and stored in
[media](../media/README.md) with a ULID.

```ts
import { DOCUMENT_UPLOAD_TYPES, IMAGE_UPLOAD_TYPES } from '@db3.ai/app/media';

{
	method: 'POST', path: '/teams/:team/files', status: 201,
	upload: {
		types: [...IMAGE_UPLOAD_TYPES, ...DOCUMENT_UPLOAD_TYPES],
		maxBytes: 20 * 1024 * 1024,
		folderPath: '/Attachments',
		library: async ({ service, actor, params }) => service.teamLibrary(actor.id, params.team!),
	},
	handle: ({ file }) => ({ id: file!.id, name: file!.name, mimeType: file!.mimeType }),
}
```

The browser sends the file itself as the body, with
`content-type: application/octet-stream` and the name, URI-encoded, in `x-file-name`:

```ts
await fetch(`/api/apps/notes/teams/${team}/files`, { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) } });
```

The router signs the caller in and calls `library` before reading any of the
body; throw `AppRouteError` there to refuse. The body then streams through
`app.media.storeUpload`, so it is never held in memory: the extension must be one
of `types`, the first bytes must match it, the file may not pass `maxBytes`, text
must be UTF-8, and images are decoded and written again. A refused file answers
400 with `{ message }`, such as `Quote.pdf is not a PDF file.`, and leaves nothing
stored. `handle` runs after with the stored file as `file`. Upload routes are
documented in OpenAPI with a binary body and are never offered as AI tools. Other
routes refuse an `application/octet-stream` body.

`maxBytesByType` sets a different limit for some kinds, such as videos:

```ts
import { VIDEO_UPLOAD_TYPES } from '@db3.ai/app/media';

upload: {
	types: [...IMAGE_UPLOAD_TYPES, ...VIDEO_UPLOAD_TYPES],
	maxBytes: 20 * 1024 * 1024,
	maxBytesByType: { mp4: 1024 ** 3, mov: 1024 ** 3, webm: 1024 ** 3 },
	library: async ({ service, actor, params }) => service.teamLibrary(actor.id, params.team!),
},
```

`VIDEO_UPLOAD_TYPES` is MP4 (`.mp4`, `.m4v`), QuickTime (`.mov`, what iPhones
record) and WebM. Videos are checked by their first bytes and stored as they
are; nothing decodes them.

#### Large files: resumable uploads

One request is fine for a screenshot, but a phone video can be gigabytes: proxies
cap a request (Cloudflare at 100 MB) and a dropped connection would start it all
again. Every upload route therefore also takes a file in parts, with the
[tus 1.0](https://tus.io/protocols/resumable-upload) core protocol, so any tus
client works too. In the browser use `uploadFile()`:

```ts
import { uploadFile } from '@db3.ai/app/media/upload-client';

const stored = await uploadFile<{ id: string }>(`/api/apps/notes/teams/${team}/files`, file, {
	onProgress: (sent, total) => progress.value = sent / total,
	signal: controller.signal,
});
```

It sends 8 MiB parts (`partBytes` changes that), each a slice of the file so the
browser never reads the whole file into memory. After a dropped connection or a
server error it waits, asks how much arrived and sends the rest (`retries`, 5 by
default). It answers what `handle` returned, as one request would.

What happens on the wire, every request with `Tus-Resumable: 1.0.0`:

| Request | Answer |
| --- | --- |
| `POST <route>` with `Upload-Length` and `x-file-name` | `201`, `Location: <route>/<upload id>` |
| `PATCH <route>/<id>` with `Upload-Offset`, body `application/offset+octet-stream` | `204` and the new `Upload-Offset`; the last part answers the route's status and `handle`'s result |
| `HEAD <route>/<id>` | `Upload-Offset` and `Upload-Length` |
| `DELETE <route>/<id>` | `204`, the upload is cancelled |

Each request signs the caller in again. Starting an upload checks the name's
kind, the size against `maxBytes` and asks `library`, so a caller who may not
upload is refused before any bytes are sent. Only the person who started an
upload can continue it, and only on the same route and parameters. The first
bytes are checked as soon as they arrive, so a renamed file is refused at once.
The last part stores the file through `app.media.storeUpload` with the same
checks as a single request. Its answer is kept, so a client that lost it can send
the last part again.

Parts are written to disk as they arrive, never held in memory, in
`media.uploads.directory` (default `db3-uploads` in the system's temporary
directory). Every web process of the app must reach that directory, so point it
at a shared volume when you run more than one. Unfinished uploads expire after
`media.uploads.lifetimeMs` (one day) and are removed when someone starts a new
one; a person can have 16 unfinished at once.

#### Routes that keep files themselves

Some files don't belong in media: a backup going to a bucket, a file for an
app's own storage disk. Give such a route `types: 'any'` (or a list of kinds) and
`accept` instead of `library`. It works the same way, in one request or
resumable, but `handle` gets the file as a stream in `body`, with its name as
`fileName`, and keeps it wherever it likes:

```ts
{
	method: 'POST', path: '/teams/:team/exports', status: 201,
	upload: {
		types: 'any',
		maxBytes: 5 * 1024 ** 3,
		accept: async ({ service, actor, params, fileName }) => service.mayExport(actor.id, params.team!, fileName!),
	},
	handle: async ({ service, params, body, fileName }) => service.saveExport(params.team!, fileName!, body as Readable),
}
```

`accept` runs before any bytes are read (and again when the last resumable part
arrives); throw `AppRouteError` to refuse. `handle` must read `body` to the end;
past `maxBytes` the stream fails with a 400. A resumable upload's parts wait on
disk and reach `handle` as one stream once the last part arrives. With
`types: 'any'` nothing checks the first bytes.

### Download routes: one way files go out

A route with `download` sends one file from media. Its path names the file as
`:file`, and it has no `handle`:

```ts
{
	method: 'GET', path: '/teams/:team/files/:file',
	download: { library: async ({ service, actor, params }) => service.teamLibrary(actor.id, params.team!) },
}
```

The router signs the caller in and calls `library`; throw `AppRouteError` there
to refuse. The id is looked up only in that library: a file item's id sends its
latest version, a version's own id sends that version (cached as immutable).
`?about` answers `{ id, name, mimeType, size, version, versions }` as JSON, and
`?download` asks the browser to save the file. A `Range` request gets `206` and
only those bytes, read from that place in storage, so videos play and seek. Versions come newest first as
`{ id, createdAt, conversation, run }`: the chat and run that wrote a version
when an agent did, null otherwise.

Every response carries `x-content-type-options: nosniff` and a
`content-security-policy` with `sandbox`, so a file never runs as your app,
even when someone opens its address directly. HTML and SVG may run their own
scripts and load styles, fonts and images over https, but cannot post forms or
reach your pages and cookies; every other type cannot run anything. Only your
app's own pages may show a file in a frame. The bytes
are streamed from storage, never held in memory. Download routes are never
offered as AI tools.

#### Short-lived links

A program that cannot sign in, such as a coding sandbox fetching an attached
video or a provider reading a file by URL, can be given a link to one file:

```ts
import { appRouteLink } from '@db3.ai/app/apps';

const url = new URL(appRouteLink({ appId: 'notes', path: `/teams/${team}/files/${file}`, actor: userId }), origin);
// https://example.com/api/apps/notes/teams/…/files/…?link=…
```

The link works for that exact path only, for 15 minutes (`expiresInMs`, at most
an hour). It acts as `actor`, so `library` still runs: someone who loses access
stops their links working too. It is signed with a key derived from the app's
security key. Anyone holding it can fetch the file until it expires, so hand it
only to the program that needs it, never to a model or a page.

To record who changed what, wrap the routes before the app returns them: the
wrapper sees every HTTP and MCP call, with the actor the main app passed.

## Lifecycle and administration

The base service provides these overridable asynchronous hooks:

- `install()` runs after migrations on install/upgrade. Make it retry-safe.
- `start(context)` starts resources. Use `context.defer(cleanup)` immediately
  after acquiring each resource. Cleanup runs in reverse order, including when
  startup fails. Constructors and module imports should not start resources.
- `uninstall()` handles durable deregistration and preflight checks. Throw if
  outstanding jobs or schedules would be stranded. The framework does not infer
  job cancellation from a deleted directory.

Before changing an installation the framework checks the queue for the app's
jobs (`queue.hasPendingJobs('<id>.')`), including delayed and chained ones, so
none is stranded. Disable and uninstall refuse while any is outstanding: stop
scheduling and drain first. An upgrade (`install` of an installed app) refuses
only jobs its new version no longer declares, so a job that queues its own next
run, like a daily check, does not block every deploy. A declared job must still
read payloads that the previous version queued.

`application.apps.manage(action, id)` supports install, enable, disable and uninstall
inside an explicitly authorized **single-process** main app. It rejects new app HTTP
requests while waiting for existing app requests, closes owned resources, applies
the action and boots the remaining apps. The Starter exposes it only to the
configured administrator, with recent session authentication and Origin
protection. Set `APPS_MANAGE_ONLINE=true` and `APP_ADMIN_USER_ID` to the ID of a
provisioned, verified account. Use this option when one process runs these app
services. Calls outside the route adapter must use `apps.run()` to
participate in draining, and background resources must register cleanup.

For multiple processes, stop all affected web/worker runtimes and use the CLI.
The database advisory lock serializes installers; it cannot stop other processes.
Boot never applies migrations. `App.close()` releases app resources before shared
framework services. Installation covers the whole main app, not one tenant.

## App-owned migrations and down migrations

Sub app models stay out of the main app's model list and schema snapshot. Tables must
start with `{id}_`, such as `social_opportunities`. Each app owns `database/`, its
snapshot and immutable `.mjs` migrations beside `App.ts` (beside `dist/App.js` when
packaged). The framework keeps installation metadata in `db3_apps` and a separate
ledger such as `db3_app_social_migrations`. MariaDB is currently supported.

Boot also accepts code older than the installation, down to
`db3_apps.compatible_from`, which only a contract migration raises, so the
previous release still boots after an expand-only upgrade.

Generate changes locally, before publishing:

```sh
npm run db3 -- apps:make-migration social add_topic
```

Review and commit the migration and snapshot. The app author owns both `up()` and
`down()`. Generated `down()` defaults to an explicit refusal because an automatic
reverse can destroy data. Author and test a reversal **before first installing**
that migration if rollback is supported. The Social initial migration retains
that deliberate refusal. Do not rewrite an already applied migration to add one.

For a migration with an authored reversal, stop consumers and run:

```sh
npm run db3 -- apps:disable social
npm run db3 -- apps:rollback social
```

Rollback runs the latest migration's `down()` once, not every historical migration.
It can delete data and is deliberately absent from the web controls. The app is
left unavailable until `apps:install` reapplies its current migrations. Uninstall
never calls `down()` automatically and retains tables, records and history.

Increase the stable `x.y.z` manifest/package version for releases and use install
for upgrades. Installation fingerprints migration bytes and refuses changed or
missing history and version downgrades. A failed migration, install hook or schema
check leaves a failed installation; repair and retry. MariaDB DDL is not atomic.
Use `await application.apps.load(id)` before `application.apps.migrations(id)` for inspection or
source tooling outside the supplied commands. Never generate inside node_modules.

## Extract the same app to npm

Social includes an independent build and private package named `@db3.ai/social`.
The name is an example, not a claim of publication. From the main app's root:

```sh
npm pack ./apps/social --pack-destination /tmp
mv apps/social /tmp/social-source
npm install /tmp/db3.ai-social-0.1.0.tgz
```

Choose an unused extraction destination. Stop running consumers before switching
sources; restart/rebuild afterward. Do not keep both copies in discovery. No main app
source edits are needed. Install from the Apps screen or `apps:install social`.
An identical local/package version reuses the existing migration history.

The npm package exports `package.json`, ships a root `manifest.json`, uses a
framework peer dependency and declares:

```json
{
	"name": "@your-scope/social",
	"db3": {
		"app": true,
		"entry": "./dist/App.js",
		"client": "./dist/client/index.js"
	},
	"exports": {
		".": { "types": "./dist/App.d.ts", "import": "./dist/App.js" },
		"./package.json": "./package.json"
	},
	"files": ["manifest.json", "dist"]
}
```

The final npm name segment (`social`) is its identifier. Discovery reads only
marked **direct** dependencies/optionalDependencies; it does not execute or scan
all transitive packages. Export the root service for generated types. Include
compiled browser code and copy migrations unchanged into `dist/database/`.
Social's build shows this complete pattern. Outside the monorepo, install its
declared development dependencies before building. `shared/` stays optional.

To remove an app, click **Uninstall · keep data**, then delete its local folder
or run `npm uninstall @db3.ai/social`. In multi-process main apps use
`apps:uninstall social` while all consumers are stopped and code is still present.
Rebuild the browser and restart servers after code removal. There are no main app
imports to clean up. Required dependants must be removed first. If enabled code
was deleted prematurely, restore it to run its uninstall hook. Reinstalling a
compatible copy recovers retained data. Npm lifecycle scripts never migrate SQL.

## Verification and boundaries

Keep a sub app's behaviour tests with its own code and import the smallest
feature entry that exercises the contract. Add those test paths to the main app's
Vitest configuration so a focused `npm test -- <test path>` runs them without
selecting every other feature. Use real framework services and install only the
models required by that fixture. Reserve complete main app bootstrap and all-app
schemas for tests that verify composition, discovery or cross-app workflows.
This keeps adding an unrelated app from expanding each existing test's import
graph and schema setup. Full main app and package checks remain the release boundary.

`npm run framework:apps:test` builds actual tarballs, installs them into a clean
temporary consumer, generates service types, compiles TypeScript, builds discovered
browser entries, migrates a disposable database, runs real npm uninstall and
reinstall, and checks that records survived. Starter tests cover authenticated
routes and administrator actions; framework tests cover discovery, dependencies,
cleanup, in-flight draining, schema failures, history integrity and authored down
migrations.

Apps are trusted code in the main app's process, not a security sandbox. The manifest
supports visual exploration; visual definition editing, automatic social-platform
discovery, tenant installations and live replacement of existing code are future
work. Main app authentication and authorization remain mandatory regardless of menu
visibility.
