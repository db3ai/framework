# Web and worker processes

A web process can serve requests and run jobs together. Separate the worker when slow jobs compete with requests or need different resources.

## Choose where a job runs

For a small Notes app, start with one process. For an app that generates large reports, give the reports queue its own process. The web process can accept another request while the worker prepares the file. Check that a running worker listens to every queue you dispatch to.

[Queue configuration](/framework/docs/queue-overview) · [Scheduled work](/framework/docs/scheduler)

## Check a release

Send a small job in a test environment and follow its ID through dispatch, claim and completion. If it stays waiting, compare the producer and worker queue names and connections. If it failed, check the recorded error and any work already done before retrying.

[Check readiness](/framework/docs/cloud-health) · [Retry a job](/framework/docs/cookbook-retries)
