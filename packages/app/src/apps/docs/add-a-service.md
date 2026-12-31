# Add a service to your app

A report can start from a screen, a command or an AI tool. Put the rule for choosing a download or a background job in one service so all three callers make the same decision.

## Choose the boundary

Reports is a sub app because it owns a feature that could have its own screens, routes and models. Exports is a service inside Reports because it owns one policy that several callers need. Queue is a framework service that can run the resulting work. Keep a simple calculation used in one place next to its caller.

The file names and boundary checker below belong to the TypeScript framework. In other languages, follow the same ownership decisions using the module and test conventions of that edition.

[Apps and sub apps](/framework/docs/apps) · [Services and contracts](/framework/docs/public-contracts)

## Give each file a predictable home

Start at the project root. Create `apps/reports/manifest.json` and `apps/reports/App.ts`. Under `apps/reports/services/exports/`, put the public promise in `contract.ts` and the implementation in `ExportService.ts`. The feature entry point creates the service. There is no second app manifest for Exports.

Keep the service's instructions in `README.md` and its behaviour checks in `tests/ExportService.test.ts` beside the implementation. Add `models/` or `examples/` only when they have an owner and a purpose. The framework library itself uses `packages/app/src/<service>/` with a public `index.ts` and a `contracts/` directory. Your application service uses the smaller layout shown here.

## Define the contract first

The server checks permission and counts the rows the caller may read. It passes that number to `reports.exports.plan(rows)`. Up to 500 rows means `download`. A count of 501 means `queue`. A negative or fractional count raises an error. This operation chooses a delivery method. It never creates a file or dispatches work.

## Connect the service

Default-export the service interface from `contract.ts`. Implement it in the class and construct the instance in `App.ts`. Pass the download limit at construction. Pass each request's row count to the method. A shared instance must never retain the last viewer or their report.

Install and enable Reports as a feature app. In a Reports route, call `service.exports.plan(rows)` with the server's count. For a queued export, send the report identifier to the worker and check access again when it runs.

[Install a feature](/framework/docs/apps) · [Dispatch work](/framework/docs/queue-overview)

## Keep the hundredth service predictable

Code outside Exports imports only its contract. The app entry point and tests can import its implementation. When a second app needs Reports, expose the operation through the Reports app's own contract, name that file in its manifest and declare the dependency in the calling app's `requires` or `optional`. Keep the internal ExportService private.

Run `npx db3 apps:check` from the application root with the current TypeScript CLI. Add it to CI beside the type checker and behaviour tests. If the project uses `ARCHITECTURE.md`, update the diagram and explanation first, then run `npx db3 apps:check --accept` and review the recorded structure. A boundary check can catch a private import. Only a behaviour test will catch a decision that changed at 500 rows.

[Testing](/framework/docs/testing) · [Read the TypeScript example](/framework/docs/typescript/0.2.0/add-a-service)
