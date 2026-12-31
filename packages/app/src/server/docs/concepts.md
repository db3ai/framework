# How an app works

Follow a request from a browser to a saved note. The same boundaries apply when a command, worker or AI tool starts the work.

## Start the application

At startup the application reads its settings, connects the services it needs and registers routes and job handlers. The application owns these services for the life of the process. A web process and a separate worker each start their own application.

[App lifecycle](/framework/docs/app) · [Configuration](/framework/docs/config)

## Handle one request

When someone saves a note, the server identifies the caller, validates the input and checks that the note belongs to that caller. The user and request ID belong to this request. Storing either on a shared service can mix up two people using the app at the same time.

[Build an API](/framework/docs/guide-api) · [Authentication](/framework/docs/auth) · [Validation](/framework/docs/validation)

## Save the change and hand off slow work

The model defines the fields and their rules. After the save succeeds, a worker can generate a summary. Give it the note ID and the scope it needs to check access again. If a newer edit arrives while the summary runs, check the revision before saving the result.

The Python preview covers the worker and local AI service. A TypeScript, Go or Rust app can own the web request and records, then send work to Python over Redis.

[Records and fields](/framework/docs/active-record) · [Queue](/framework/docs/queue-overview) · [AI](/framework/docs/ai)
