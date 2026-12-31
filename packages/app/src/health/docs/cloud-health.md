# Readiness and logs

A running process can still be unable to serve a request. A readiness check gives operators a way to tell the difference during a release.

## Check the dependencies that matter

For a notes app, a database outage blocks saving notes. A missing optional AI provider can leave editing available. Give these checks stable names so you can see which dependency changed after a deploy.

[Application configuration](/framework/docs/app-config) · [Database access](/framework/docs/active-record)

## Trace the failed operation

In db3 Cloud, start with the affected process and release. Match the request ID to its log records. A healthy web process cannot tell you whether a worker finished a specific job. Check the job ID and worker logs separately.

[Application logs](/framework/docs/logging) · [Web and worker processes](/framework/docs/cloud-roles)
