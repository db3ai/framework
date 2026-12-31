# Framework structure

Choose the part of the application you want to change. Each link opens the corresponding service or workflow in this edition.

## Application and services

The application creates and configures the services. A feature brings together the routes, models and jobs for one part of your product. Start here when adding a feature or changing how the app starts.

[Services and contracts](/framework/docs/public-contracts) · [Project layout](/framework/docs/project-structure) · [App](/framework/docs/app) · [Config](/framework/docs/config) · [Sub apps](/framework/docs/apps)

## Browser and server

The browser displays data and sends requests. The server decides who can perform each action and which fields to return. Use the same checks for browser actions and tools.

[HTTP](/framework/docs/guide-api) · [Validation](/framework/docs/validation) · [Auth](/framework/docs/auth) · [Security](/framework/docs/security) · [URLs](/framework/docs/url) · [Server rendering](/framework/docs/ssr)

## Records and files

Models and fields describe records. Migrations change the database schema. Storage owns file contents, while Media organises files for application users.

[ActiveRecord](/framework/docs/active-record) · [Fields](/framework/docs/fields) · [Queries](/framework/docs/queries) · [Migrations](/framework/docs/migrations) · [Cache](/framework/docs/cache) · [Storage](/framework/docs/storage) · [Media](/framework/docs/media)

## Work and delivery

Use a queue for work that must outlive the current request. Events connect code in one process. WebSockets carry updates to connected clients.

[Queue](/framework/docs/queue-overview) · [Scheduler](/framework/docs/scheduler) · [Flows](/framework/docs/flows) · [Serialization](/framework/docs/serialization) · [Events](/framework/docs/events) · [WebSockets](/framework/docs/websocket) · [Notifications](/framework/docs/notifications) · [Mail](/framework/docs/mail)

## AI and operations

An agent calls tools that your application exposes. Follow a run from its inputs to its usage, then check the services and workers that carried it out. The Python preview focuses on Redis workers and local AI.

[Agents and tools](/framework/docs/ai-agents) · [Local AI Server](/framework/docs/ai-server) · [Usage](/framework/docs/ai-usage) · [Billing](/framework/docs/billing) · [Health](/framework/docs/cloud-health) · [Logging](/framework/docs/logging) · [db3 Cloud](/framework/docs/cloud)

## Inside a framework service

In the TypeScript framework, open `packages/app/src/queue/` to see the pattern. The public entry point is `index.ts`. The service owns its README, contracts and drivers. Read a file in `examples/` alongside the test that imports it in `tests/examples/`. The same division of responsibilities can have different file names in other languages.

[Queue example](/framework/docs/example-queue) · [Testing](/framework/docs/testing) · [API reference](/framework/docs/api-reference)
