/** Generated from service-owned docs/services.json files. */
export const serviceProfiles = [
	{
		"guide": "ai",
		"name": "AI",
		"input": "A provider, model, instructions and any tools the agent may call.",
		"action": "Runs the request and tracks provider usage.",
		"policy": "Authorize each tool call and review output before applying changes.",
		"terms": "llm chatbot language model",
		"owner": "ai"
	},
	{
		"guide": "apps",
		"name": "Sub apps",
		"input": "A manifest, entry point and feature code such as routes, models and screens.",
		"action": "Discovers the feature and connects it to the host application's lifecycle.",
		"policy": "Define the feature boundary and who can use it.",
		"terms": "plugin module feature install subapp",
		"owner": "apps"
	},
	{
		"guide": "auth",
		"name": "Auth",
		"input": "An account lookup, sign-in method and session settings.",
		"action": "Verifies identity and manages the signed-in session.",
		"policy": "Check which records and actions this account may access.",
		"terms": "login log in sign in authentication password passkey",
		"owner": "auth"
	},
	{
		"guide": "billing",
		"name": "Billing",
		"input": "An account, prices and usage to meter.",
		"action": "Tracks billable activity and connects it to billing operations.",
		"policy": "Set prices, spending rules and access when payment fails.",
		"terms": "stripe invoices credits charge",
		"owner": "billing"
	},
	{
		"guide": "cache",
		"name": "Cache",
		"input": "A store, a key, a value and a lifetime.",
		"action": "Reuses a stored value until it expires or is removed.",
		"policy": "Include the right account scope and invalidate stale entries.",
		"terms": "ttl speed reuse",
		"owner": "cache"
	},
	{
		"guide": "config",
		"name": "Config",
		"input": "Settings, defaults and environment values for this deployment.",
		"action": "Resolves the values used to configure services.",
		"policy": "Keep secrets on the server and choose safe defaults.",
		"terms": "settings environment variables",
		"owner": "config"
	},
	{
		"guide": "active-record",
		"name": "ActiveRecord",
		"input": "A database connection, a model and its field definitions.",
		"action": "Loads rows as records and writes changes through the model.",
		"policy": "Scope queries to the current account and enforce business rules.",
		"terms": "database orm save rows persist",
		"owner": "db"
	},
	{
		"guide": "fields",
		"name": "Fields",
		"input": "A field type, its options and a value.",
		"action": "Applies the field's validation, storage conversion and display rules.",
		"policy": "Choose which fields may be set or returned.",
		"terms": "column types transform format",
		"owner": "db"
	},
	{
		"guide": "migrations",
		"name": "Migrations",
		"input": "A target database and ordered schema changes.",
		"action": "Applies changes and records which migrations have run.",
		"policy": "Plan backups and keep old and new app versions compatible during rollout.",
		"terms": "schema upgrade alter table",
		"owner": "db"
	},
	{
		"guide": "events",
		"name": "Events",
		"input": "An event, its data and registered listeners.",
		"action": "Calls listeners for that event within the process.",
		"policy": "Choose when to publish and which reactions need durable work.",
		"terms": "listener emit subscribe",
		"owner": "events"
	},
	{
		"guide": "flows",
		"name": "Flows",
		"input": "A workflow definition, inputs and handlers for its steps.",
		"action": "Runs the steps and records their progress.",
		"policy": "Decide where approval is needed and how to recover a failed step.",
		"terms": "workflow automation pipeline",
		"owner": "flows"
	},
	{
		"guide": "in-app",
		"name": "In-app messages",
		"input": "A recipient and a message to keep in the application.",
		"action": "Stores inbox items and tracks read state.",
		"policy": "Choose recipients and actions for each message.",
		"terms": "inbox unread",
		"owner": "in-app"
	},
	{
		"guide": "logging",
		"name": "Logging",
		"input": "A log destination, severity, message and context.",
		"action": "Writes a structured diagnostic event to the configured destination.",
		"policy": "Choose useful identifiers and remove sensitive values.",
		"terms": "logs diagnostics debug errors",
		"owner": "logging"
	},
	{
		"guide": "mail",
		"name": "Mail",
		"input": "A transport, sender, recipient and message content.",
		"action": "Hands the message to the transport and reports the send outcome.",
		"policy": "Choose when to send and handle delivery failures.",
		"terms": "email smtp send",
		"owner": "mail"
	},
	{
		"guide": "media",
		"name": "Media",
		"input": "A managed folder, file content and metadata.",
		"action": "Tracks files and their revisions so users can browse and preview them.",
		"policy": "Choose permitted file types and who may share a revision.",
		"terms": "image photo gallery version",
		"owner": "media"
	},
	{
		"guide": "notifications",
		"name": "Notifications",
		"input": "A recipient, message and configured delivery channels.",
		"action": "Routes the notice to the chosen channels.",
		"policy": "Respect preferences and decide when a notice is useful.",
		"terms": "push alerts notify",
		"owner": "notifications"
	},
	{
		"guide": "queue-overview",
		"name": "Queue",
		"input": "A registered job name, a payload and a queue with a worker.",
		"action": "Accepts the job for processing. A worker runs it and records the outcome.",
		"policy": "Make retries safe and check completion before showing a result.",
		"terms": "background jobs asynchronous worker later defer retry task tasks",
		"owner": "queue"
	},
	{
		"guide": "scheduler",
		"name": "Scheduler",
		"input": "A job, a schedule and the time zone it follows.",
		"action": "Arranges for a queue worker to run the job when it is due.",
		"policy": "Choose how to handle missed or repeated work.",
		"terms": "cron recurring every night daily timer",
		"owner": "scheduler"
	},
	{
		"guide": "security",
		"name": "Security",
		"input": "An application key and the value to protect.",
		"action": "Encrypts private values and checks them when they are read.",
		"policy": "Decide who can read the plaintext and where keys are kept.",
		"terms": "secret encryption protect",
		"owner": "security"
	},
	{
		"guide": "serialization",
		"name": "Serialization",
		"input": "A supported value and the types needed to restore it.",
		"action": "Encodes the value for storage or transport and reconstructs it later.",
		"policy": "Keep payloads compatible with the workers that read them.",
		"terms": "serialize deserialize encode decode",
		"owner": "serialization"
	},
	{
		"guide": "app",
		"name": "App",
		"input": "Configuration and the services a process needs.",
		"action": "Starts one application and supplies request context to its services.",
		"policy": "Choose which services to enable and when to shut down.",
		"terms": "startup boot lifecycle",
		"owner": "server"
	},
	{
		"guide": "ssr",
		"name": "Server rendering",
		"input": "A request, a renderer and the build's asset manifest.",
		"action": "Combines rendered content, assets and initial browser state into an HTML response.",
		"policy": "Select the data this visitor is allowed to see.",
		"terms": "server side rendering hydration html",
		"owner": "ssr"
	},
	{
		"guide": "storage",
		"name": "Storage",
		"input": "A configured disk, a path and the bytes to write.",
		"action": "Stores the file and makes it available to read by path.",
		"policy": "Check access before accepting an upload or serving a download.",
		"terms": "s3 bucket disk file upload download",
		"owner": "storage"
	},
	{
		"guide": "url",
		"name": "URLs",
		"input": "A base address, path and query parameters.",
		"action": "Builds a link for a browser or another service.",
		"policy": "Choose which destinations and parameters are safe to share.",
		"terms": "links addresses",
		"owner": "url"
	},
	{
		"guide": "validation",
		"name": "Validation",
		"input": "Incoming values and rules for each field.",
		"action": "Checks the values and reports which rules failed.",
		"policy": "Decide who may submit the change and how to show errors.",
		"terms": "check input form invalid",
		"owner": "validation"
	},
	{
		"guide": "websocket",
		"name": "WebSockets",
		"input": "A connection, an authorized subscription and a message.",
		"action": "Delivers updates to connected clients.",
		"policy": "Recheck permissions and recover missed changes on reconnect.",
		"terms": "live updates real time socket",
		"owner": "websocket"
	}
];
