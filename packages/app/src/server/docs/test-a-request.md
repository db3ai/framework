# Test a request from end to end

Start with the result a user can observe. For a note editor, a successful save should be visible on the next read, and a different user should never see that note.

## Arrange a small test

Start the same application that serves real requests with a disposable database and isolated storage. Create two users. Save one note as the first user and keep its ID. When the HTTP library supports in-process requests, use them to exercise the routing and validation code without opening a port.

[Application lifecycle](/framework/docs/app) · [HTTP requests](/framework/docs/guide-api)

## Change one condition at a time

Read the note as its owner, then as the second user. Assert that the second response contains no note text. Try to save a blank title. Read the original note again and check that the failed edit left it unchanged.

[Request validation](/framework/docs/validation) · [Account access](/framework/docs/auth)

## Follow background work

For a worker, submit one known payload to an isolated queue and run one attempt. Check the receipt and the saved result. Then simulate a retry and verify that a second attempt cannot create a duplicate result. In the Python preview you can use the Redis classifier walkthrough with a fresh prefix for each test.

Close the application and remove the test data even when an assertion fails. Keep the example and the test in the same service so the test imports the code readers see.

[Queue example](/framework/docs/example-queue) · [Testing a workflow](/framework/docs/guide-testing)
