---
name: db3-cloud
description: How db3 Cloud hosts and runs apps - apps, environments, deploys, databases, variables, domains, passwords, logs - and how to use the db3 CLI, the Cloud API and the Cloud MCP server. Use when deploying or publishing an app, explaining where an app runs, reading its status or logs, adding a database or domain, or answering questions about db3 Cloud.
---

# db3 Cloud

db3 Cloud runs apps for an organisation on machines it manages. Read this before deploying, explaining hosting, or changing anything an app needs from Cloud.

## Words

- **Organisation**: the account that owns apps, machines, members and billing.
- **App**: one codebase. Each app has **environments** (Production first; others such as Staging or Preview), and each environment runs on its own and has its own database, files, variables and address.
- **Deployment**: one build of one commit, released to one environment. A failed release leaves the previous one serving.
- **Processes**: `web` (serves HTTP), `queue` and `worker` (background jobs), `scheduler` (timed jobs).
- **Resources**, per environment: MariaDB (the only managed database: backups, point-in-time restore, resizing), disks and db3 Storage (S3-compatible) for uploads.
- **Network**, per environment: a public address with HTTPS, custom domains, an optional site password, and a switch that hides the site from search engines.
- **Variables**: secrets and settings per environment. Never put secrets in code.

## How an app describes itself

`db3.app.json` at the app root names its processes and dependencies, for example:

```json
{ "database": { "engine": "mariadb", "migrate": "db:migrate" } }
```

Cloud reads it on each deploy. Removing a dependency from the file never deletes data. Add a database only when the app must store data on the server; an app that keeps nothing on the server needs none.

Keep the file's processes light enough for one machine: that is what local development (Dock), previews and every unnamed environment run. Scale a named environment with an `environments` block, keyed by its branch name (`production` for Production). It changes copies and sizes of processes by name, adds processes such as a worker, and sizes the database (`port`, `health` and a Dockerfile `target` stay in the file's own processes):

```json
{
  "environments": {
    "production": {
      "processes": { "web": { "replicas": 3, "memoryMiB": 1024 }, "worker": { "kind": "worker", "replicas": 2 } },
      "database": { "memoryMiB": 4096 }
    }
  }
}
```

A new `worker` with no `script` or `command` runs the app's own start with `DB3_QUEUES` set to every queue (or its `queues`), so a db3 framework app needs no worker command; the web process then stops taking jobs.

## Deploying

From a developer's machine or an agent with a shell:

```sh
curl -fsSL https://db3.ai/cli.sh | sh   # installs the db3 CLI (Node.js 20+)
db3 login --json                         # prints a link and code; a person approves it once
db3 deploy ./folder --json               # builds, releases, prints {"url": ...}
```

`db3 deploy` detects how to run the folder (db3.app.json, Dockerfile, Node app, static site builder, plain HTML or WordPress). Never ask for a person's password; `db3 login` uses a link they approve.

Inside db3 Studio, you cannot deploy: the person publishes with Studio's Publish control. Never claim an app is live because you changed code.

## Reading state without changing anything

```sh
db3 inspect                     # apps, deployments, addresses, servers, alerts
db3 inspect app NAME            # processes, memory, restarts, variable names, backups
db3 inspect logs NAME web       # a process's recent log
db3 inspect build NAME          # the newest build's log
```

`db3 inspect` only reads. Cloud is also an MCP server at `https://db3.ai/mcp`; its tools are the routes the Cloud portal uses, starting with `inventory`.

## Changes that need care

- A migration the running release cannot survive (renaming or dropping what it uses) waits for approval. Show the person what data is kept, changed or lost before they approve.
- Nothing running can be deleted directly: an environment is stopped first (its database is backed up), and deleted environments are kept for 30 days.
- Say why when you change something through the API, with an `X-DB3-Reason` header; it appears in the app's Activity.

## Full reference

Fetch these when you need detail; they always match what Cloud does now:

- Agent guide: https://db3.ai/api/cloud/agent-guide.md (choosing a stack, deploy, templates, domains, builds)
- Every route with its risk and MCP tool name: https://db3.ai/api/cloud/reference.md
- Machine-readable API: https://db3.ai/api/cloud/openapi.json
- Site index for AI tools: https://db3.ai/llms.txt
