# The db3 philosophy

Start with what a person wants to do. Give that operation a clear owner and a contract that another developer, a screen or an AI tool can understand.

## One decision in one place

Imagine a user requesting a report from a screen. Later you add a command and an AI tool that request the same report. All three callers should ask the same service whether to offer an immediate download or queue the work. Each caller can present the answer differently. Changing the limit should require one change and one set of behaviour tests.

[Build the report service](/framework/docs/add-a-service) · [Queue](/framework/docs/queue-overview)

## Make the boundaries visible

The main app manages shared resources. A sub app groups a feature's screens, routes and data. A service owns a smaller capability and publishes the operations other code can use. Follow the folders from the feature to its service, then open its contract to see the inputs and results. This is the same route through the code whether a project has two services or a hundred.

[Framework structure](/framework/docs/framework-structure) · [Services and contracts](/framework/docs/public-contracts)

## Put knowledge beside the thing it describes

A field knows how its value is validated, stored and presented. A model brings fields together. Your application decides who can read or change that record. Keeping these decisions separate lets a browser and a background worker share the same rules without sharing a request or a user session.

[Fields](/framework/docs/fields) · [ActiveRecord](/framework/docs/active-record) · [Authentication](/framework/docs/auth)

## Keep the code and the explanation together

A contract names the operation. An example shows a real call. A test checks the result and what happens when an input is wrong. Keep these together so a person or coding agent can follow the same evidence. In this book you can try the export decision, read the exact implementation and see the test that checks its limit.

[How an app works](/framework/docs/concepts) · [Test a request](/framework/docs/test-a-request)
