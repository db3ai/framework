# db3 Cloud

db3 Cloud brings the application release, its running processes and their logs together. You can run the framework independently and use Cloud when you want to manage those parts in one place.

## From a local app to a release

Start with a working build and a repeatable migration command. Check which process serves HTTP and which processes take jobs. Keeping these roles explicit lets you move slow work off the web process as traffic grows.

[Web and worker processes](/framework/docs/cloud-roles) · [Safe migrations](/framework/docs/guide-safe-migrations)

## Investigate a failed request

If someone saves a note but its summary never arrives, first check whether the web process accepted the request. Use the request ID in its logs. Then check the worker for the same job ID and inspect the failure before retrying. This separates a failed save from a stalled worker.

[Readiness and logs](/framework/docs/cloud-health) · [Queue](/framework/docs/queue-overview) · [Logging](/framework/docs/logging)
