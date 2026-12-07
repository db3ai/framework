---
name: db3-framework
description: Building with the db3 framework (@db3.ai/app) - ActiveRecord models, migrations, routes, queues, scheduled jobs, mail, storage, sub apps and AI agents. Use when an app depends on @db3.ai/app, when adding server features such as saving data, background jobs or AI to such an app, or when choosing how to structure one.
---

# db3 framework

`@db3.ai/app` is a TypeScript framework for apps that run on db3 Cloud: models on MariaDB, routes, a queue, schedules, mail, storage, websockets and AI agents, with Vue pages rendered on the server.

## First, read the installed guide

The framework ships its own instructions for AI tools, matched to the installed version. Read them before using any framework API:

```sh
node -p "require.resolve('@db3.ai/app/agent-instructions')"
```

Then read only what the task needs, relative to that package:

- `README.md` for setup and which service owns what.
- `src/<service>/README.md` for one service, such as `db`, `queue`, `ai`, `storage`, `mail` or `auth`.
- `src/<service>/examples/` for working examples.
- The exported declarations of `@db3.ai/app/<service>` are the exact API. Do not use files the package does not export.

If the app does not depend on `@db3.ai/app` yet, the public docs are at https://db3.ai/framework.

## Rules that matter most

- Define models with `ActiveRecord.define({ table, fields })` from `@db3.ai/app/db`; `create()` makes an unsaved record and `save()` stores it.
- Change the schema only with committed, forward-only migrations. Never synchronise the schema when the app boots.
- Keep secrets in environment variables, read in one config place; keep behaviour in code or database settings.
- Background work is a queue job the app runs itself. A timed job is a delayed job that queues the next one.
- Browser code reaches the database only through the server's API.
- Code must not know which server or process it runs on: no hard-coded hostnames.
- Name a file after the one concept it owns: `SendInvoiceJob.ts` for a class, `useInvoice.ts` for a composable.

## Before you finish

Type-check, run the app's focused tests and its migrations against a disposable database, and say which checks you ran.
