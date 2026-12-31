# Services and contracts

A service owns one capability. Its contract tells you what to give it, what it promises to do and how to recognise failure. Use the directory to find the guide and public interface for each capability.

## How the parts fit together

The main app creates shared services and controls their lifetime. A sub app groups the screens, routes and models for a feature. Inside that feature, a smaller service can expose an operation such as requesting a report. Call its public contract so the implementation can change without rewriting every caller.

For example, the TypeScript starter keeps the Social feature in `apps/starter/apps/social/`. Its manifest identifies the feature, `App.ts` connects it to the host, and its client and server directories separate screens from operations. Both Social and the main app can use the same configured Queue and Storage services.

[Add a service](/framework/docs/add-a-service) · [Framework map](/framework/docs/framework-structure) · [Sub apps](/framework/docs/apps) · [App lifecycle](/framework/docs/app)

## Find the owning service

For a background report, Queue accepts the job and records its attempts. Storage writes the finished file. The application checks who can request or download it. A successful dispatch tells you the job was accepted. Check the result separately before offering the file for download.

In the TypeScript report example the caller sends `reports.write.v1` with `{"reportId":"weekly-v1"}`. The worker reads `sources/weekly-v1.txt` from Storage and writes `reports/weekly-v1.txt`. If the source is missing, the job fails and Queue can retry it. Repeating the job replaces the same file.

[Queue](/framework/docs/queue-overview) · [Storage](/framework/docs/storage) · [Private files](/framework/docs/guide-files)

## Match the language and version

In TypeScript, use the package export and the declaration for the version you installed. In Go and Rust, compare the example with the public package or crate in your release. A shared workflow can have different method names, arguments and error types. The Python preview covers a smaller set of operations.

For example, a Python worker can receive a standalone Redis job from another language. Both processes must agree on the queue, job name and payload. A TypeScript class name or a local path alone cannot describe the work to a separate process.

[Serialization](/framework/docs/serialization) · [Background work](/framework/docs/guide-background)

## Confirm the behaviour

Look for a test that imports the example and checks its result. Change a single input and run it again. When the example uses a simulated provider response, the test verifies how the application handles that response. Check provider availability separately.

[Test a request](/framework/docs/test-a-request) · [Add a service](/framework/docs/add-a-service) · [Framework map](/framework/docs/framework-structure)
