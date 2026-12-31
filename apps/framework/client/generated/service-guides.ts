/** Generated from service docs by npm run docs:generate. */
import type { DocArticle } from "../docs";

export const serviceGuides: DocArticle[] = [
	{
		"id": "ai-server",
		"label": "Local AI Server",
		"title": "Local AI Server",
		"summary": "The local AI Server runs in Python only. Use the Python developer preview to install the model, start the server and try a website search on your CPU.",
		"sections": [
			{
				"id": "connect-an-application",
				"title": "Connect an application",
				"paragraphs": [
					"Keep the model in the Python process. A server application on the same host can send text to its authenticated loopback endpoint for embeddings. Keep the service key on the server. For background work, the Python worker also accepts embedding jobs over Redis."
				],
				"links": [
					{
						"label": "Open the Python walkthrough",
						"href": "/framework/docs/python/0.1.0a1/ai-server"
					},
					{
						"label": "Embeddings",
						"articleId": "ai-embeddings"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/ai/docs/ai-server.md",
		"packageName": "@db3.ai/app/ai",
		"area": "guides",
		"group": "ai",
		"includeSourceDocument": false
	},
	{
		"id": "add-a-service",
		"label": "Add a service to your app",
		"title": "Add a service to your app",
		"summary": "A report can start from a screen, a command or an AI tool. Put the rule for choosing a download or a background job in one service so all three callers make the same decision.",
		"sections": [
			{
				"id": "choose-the-boundary",
				"title": "Choose the boundary",
				"paragraphs": [
					"Reports is a sub app because it owns a feature that could have its own screens, routes and models. Exports is a service inside Reports because it owns one policy that several callers need. Queue is a framework service that can run the resulting work. Keep a simple calculation used in one place next to its caller.",
					"The file names and boundary checker below belong to the TypeScript framework. In other languages, follow the same ownership decisions using the module and test conventions of that edition."
				],
				"links": [
					{
						"label": "Apps and sub apps",
						"articleId": "apps"
					},
					{
						"label": "Services and contracts",
						"articleId": "public-contracts"
					}
				]
			},
			{
				"id": "give-each-file-a-predictable-home",
				"title": "Give each file a predictable home",
				"paragraphs": [
					"Start at the project root. Create `apps/reports/manifest.json` and `apps/reports/App.ts`. Under `apps/reports/services/exports/`, put the public promise in `contract.ts` and the implementation in `ExportService.ts`. The feature entry point creates the service. There is no second app manifest for Exports.",
					"Keep the service's instructions in `README.md` and its behaviour checks in `tests/ExportService.test.ts` beside the implementation. Add `models/` or `examples/` only when they have an owner and a purpose. The framework library itself uses `packages/app/src/<service>/` with a public `index.ts` and a `contracts/` directory. Your application service uses the smaller layout shown here."
				],
				"codeSampleId": "layout"
			},
			{
				"id": "define-the-contract-first",
				"title": "Define the contract first",
				"paragraphs": [
					"The server checks permission and counts the rows the caller may read. It passes that number to `reports.exports.plan(rows)`. Up to 500 rows means `download`. A count of 501 means `queue`. A negative or fractional count raises an error. This operation chooses a delivery method. It never creates a file or dispatches work."
				]
			},
			{
				"id": "connect-the-service",
				"title": "Connect the service",
				"paragraphs": [
					"Default-export the service interface from `contract.ts`. Implement it in the class and construct the instance in `App.ts`. Pass the download limit at construction. Pass each request's row count to the method. A shared instance must never retain the last viewer or their report.",
					"Install and enable Reports as a feature app. In a Reports route, call `service.exports.plan(rows)` with the server's count. For a queued export, send the report identifier to the worker and check access again when it runs."
				],
				"links": [
					{
						"label": "Install a feature",
						"articleId": "apps"
					},
					{
						"label": "Dispatch work",
						"articleId": "queue-overview"
					}
				]
			},
			{
				"id": "keep-the-hundredth-service-predictable",
				"title": "Keep the hundredth service predictable",
				"paragraphs": [
					"Code outside Exports imports only its contract. The app entry point and tests can import its implementation. When a second app needs Reports, expose the operation through the Reports app's own contract, name that file in its manifest and declare the dependency in the calling app's `requires` or `optional`. Keep the internal ExportService private.",
					"Run `npx db3 apps:check` from the application root with the current TypeScript CLI. Add it to CI beside the type checker and behaviour tests. If the project uses `ARCHITECTURE.md`, update the diagram and explanation first, then run `npx db3 apps:check --accept` and review the recorded structure. A boundary check can catch a private import. Only a behaviour test will catch a decision that changed at 500 rows."
				],
				"links": [
					{
						"label": "Testing",
						"articleId": "testing"
					},
					{
						"label": "Read the TypeScript example",
						"href": "/framework/docs/typescript/0.2.0/add-a-service"
					}
				]
			},
			{
				"id": "apps-reports-manifest-json",
				"title": "apps/reports/manifest.json",
				"codeSampleId": "apps-reports-manifest-json",
				"paragraphs": []
			},
			{
				"id": "apps-reports-services-exports-contract-ts",
				"title": "apps/reports/services/exports/contract.ts",
				"codeSampleId": "apps-reports-services-exports-contract-ts",
				"paragraphs": []
			},
			{
				"id": "apps-reports-services-exports-exportservice-ts",
				"title": "apps/reports/services/exports/ExportService.ts",
				"codeSampleId": "apps-reports-services-exports-exportservice-ts",
				"paragraphs": []
			},
			{
				"id": "apps-reports-app-ts",
				"title": "apps/reports/App.ts",
				"codeSampleId": "apps-reports-app-ts",
				"paragraphs": []
			},
			{
				"id": "packages-app-src-apps-tests-examples-exportservice-test-ts",
				"title": "packages/app/src/apps/tests/examples/ExportService.test.ts",
				"codeSampleId": "packages-app-src-apps-tests-examples-exportservice-test-ts",
				"paragraphs": [
					"This test lives in the framework checkout. It checks the example project, creates the Reports feature and calls the same service you can try here."
				]
			}
		],
		"sourcePath": "packages/app/src/apps/docs/add-a-service.md",
		"packageName": "@db3.ai/app/apps",
		"area": "guides",
		"group": "apps",
		"includeSourceDocument": false,
		"testPath": "packages/app/src/apps/tests/examples/ExportService.test.ts",
		"examplePaths": [
			"packages/app/src/apps/examples/reporting/apps/reports/manifest.json",
			"packages/app/src/apps/examples/reporting/apps/reports/services/exports/contract.ts",
			"packages/app/src/apps/examples/reporting/apps/reports/services/exports/ExportService.ts",
			"packages/app/src/apps/examples/reporting/apps/reports/App.ts"
		],
		"codeSamples": [
			{
				"id": "layout",
				"title": "Suggested project layout",
				"language": "text",
				"code": "apps/reports/\n\tmanifest.json\n\tApp.ts\n\tservices/exports/\n\t\tcontract.ts\n\t\tExportService.ts\n\t\tREADME.md\n\t\ttests/ExportService.test.ts"
			},
			{
				"id": "apps-reports-manifest-json",
				"title": "apps/reports/manifest.json",
				"language": "json",
				"code": "{\n\t\"name\": \"Reports\",\n\t\"version\": \"1.0.0\",\n\t\"apiVersion\": 1\n}\n"
			},
			{
				"id": "apps-reports-services-exports-contract-ts",
				"title": "apps/reports/services/exports/contract.ts",
				"language": "typescript",
				"code": "/** The caller authorizes the report and supplies its actual row count. */\nexport default interface Exports {\n\t/** Choose a delivery method before starting work. Invalid counts throw. */\n\tplan(rows: number): 'download' | 'queue';\n}\n"
			},
			{
				"id": "apps-reports-services-exports-exportservice-ts",
				"title": "apps/reports/services/exports/ExportService.ts",
				"language": "typescript",
				"code": "import type Exports from './contract';\n\n/** Apply the same download limit to requests from screens and tools. */\nexport class ExportService implements Exports {\n\t/** Set the maximum number of rows to serve in a single request. */\n\tconstructor(private readonly downloadLimit: number) {\n\t\tif (!Number.isSafeInteger(downloadLimit) || downloadLimit < 1) throw new Error('Invalid download limit.');\n\t}\n\n\t/** Larger exports need a worker. The caller is responsible for dispatch. */\n\tplan(rows: number): 'download' | 'queue' {\n\t\tif (!Number.isSafeInteger(rows) || rows < 0) throw new Error('Expected a non-negative row count.');\n\t\treturn rows <= this.downloadLimit ? 'download' : 'queue';\n\t}\n}\n"
			},
			{
				"id": "apps-reports-app-ts",
				"title": "apps/reports/App.ts",
				"language": "typescript",
				"code": "import { SubApp } from '@db3.ai/app/apps';\nimport type Exports from './services/exports/contract';\nimport { ExportService } from './services/exports/ExportService';\n\n/** Build the feature's services once and expose their contracts to callers. */\nexport default class Reports extends SubApp {\n\treadonly exports: Exports = new ExportService(500);\n}\n"
			},
			{
				"id": "packages-app-src-apps-tests-examples-exportservice-test-ts",
				"title": "packages/app/src/apps/tests/examples/ExportService.test.ts",
				"language": "typescript",
				"code": "import { expect, it } from 'vitest';\nimport { fileURLToPath } from 'node:url';\nimport { checkAppBoundaries } from '@db3.ai/app/apps';\nimport { App } from '@db3.ai/app/server';\nimport Reports from '../../examples/reporting/apps/reports/App';\n\nit('checks the service boundary and exercises the contract through Reports', async () => {\n\tconst root = fileURLToPath(new URL('../../examples/reporting/', import.meta.url));\n\tconst report = checkAppBoundaries(root);\n\texpect(report.problems).toEqual([]);\n\texpect(report.apps[0]?.services).toEqual(['exports']);\n\tconst host = new App({ directory: root });\n\ttry {\n\t\tconst reports = new Reports(host);\n\t\texpect(reports.exports.plan(500)).toBe('download');\n\t\texpect(reports.exports.plan(501)).toBe('queue');\n\t\texpect(() => reports.exports.plan(0.5)).toThrow('Expected a non-negative row count.');\n\t\texpect(() => reports.exports.plan(-1)).toThrow('Expected a non-negative row count.');\n\t} finally {\n\t\tawait host.close();\n\t}\n});\n"
			}
		]
	},
	{
		"id": "cloud-health",
		"label": "Readiness and logs",
		"title": "Readiness and logs",
		"summary": "A running process can still be unable to serve a request. A readiness check gives operators a way to tell the difference during a release.",
		"sections": [
			{
				"id": "check-the-dependencies-that-matter",
				"title": "Check the dependencies that matter",
				"paragraphs": [
					"For a notes app, a database outage blocks saving notes. A missing optional AI provider can leave editing available. Give these checks stable names so you can see which dependency changed after a deploy."
				],
				"links": [
					{
						"label": "Application configuration",
						"articleId": "app-config"
					},
					{
						"label": "Database access",
						"articleId": "active-record"
					}
				]
			},
			{
				"id": "trace-the-failed-operation",
				"title": "Trace the failed operation",
				"paragraphs": [
					"In db3 Cloud, start with the affected process and release. Match the request ID to its log records. A healthy web process cannot tell you whether a worker finished a specific job. Check the job ID and worker logs separately."
				],
				"links": [
					{
						"label": "Application logs",
						"articleId": "logging"
					},
					{
						"label": "Web and worker processes",
						"articleId": "cloud-roles"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/health/docs/cloud-health.md",
		"packageName": "@db3.ai/app/health",
		"area": "guides",
		"group": "health",
		"includeSourceDocument": false
	},
	{
		"id": "cloud-roles",
		"label": "Web and worker processes",
		"title": "Web and worker processes",
		"summary": "A web process can serve requests and run jobs together. Separate the worker when slow jobs compete with requests or need different resources.",
		"sections": [
			{
				"id": "choose-where-a-job-runs",
				"title": "Choose where a job runs",
				"paragraphs": [
					"For a small Notes app, start with one process. For an app that generates large reports, give the reports queue its own process. The web process can accept another request while the worker prepares the file. Check that a running worker listens to every queue you dispatch to."
				],
				"links": [
					{
						"label": "Queue configuration",
						"articleId": "queue-overview"
					},
					{
						"label": "Scheduled work",
						"articleId": "scheduler"
					}
				]
			},
			{
				"id": "check-a-release",
				"title": "Check a release",
				"paragraphs": [
					"Send a small job in a test environment and follow its ID through dispatch, claim and completion. If it stays waiting, compare the producer and worker queue names and connections. If it failed, check the recorded error and any work already done before retrying."
				],
				"links": [
					{
						"label": "Check readiness",
						"articleId": "cloud-health"
					},
					{
						"label": "Retry a job",
						"articleId": "cookbook-retries"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/queue/docs/cloud-roles.md",
		"packageName": "@db3.ai/app/queue",
		"area": "guides",
		"group": "queue",
		"includeSourceDocument": false
	},
	{
		"id": "cloud",
		"label": "db3 Cloud",
		"title": "db3 Cloud",
		"summary": "db3 Cloud brings the application release, its running processes and their logs together. You can run the framework independently and use Cloud when you want to manage those parts in one place.",
		"sections": [
			{
				"id": "from-a-local-app-to-a-release",
				"title": "From a local app to a release",
				"paragraphs": [
					"Start with a working build and a repeatable migration command. Check which process serves HTTP and which processes take jobs. Keeping these roles explicit lets you move slow work off the web process as traffic grows."
				],
				"links": [
					{
						"label": "Web and worker processes",
						"articleId": "cloud-roles"
					},
					{
						"label": "Safe migrations",
						"articleId": "guide-safe-migrations"
					}
				]
			},
			{
				"id": "investigate-a-failed-request",
				"title": "Investigate a failed request",
				"paragraphs": [
					"If someone saves a note but its summary never arrives, first check whether the web process accepted the request. Use the request ID in its logs. Then check the worker for the same job ID and inspect the failure before retrying. This separates a failed save from a stalled worker."
				],
				"links": [
					{
						"label": "Readiness and logs",
						"articleId": "cloud-health"
					},
					{
						"label": "Queue",
						"articleId": "queue-overview"
					},
					{
						"label": "Logging",
						"articleId": "logging"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/cloud.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	},
	{
		"id": "concepts",
		"label": "How an app works",
		"title": "How an app works",
		"summary": "Follow a request from a browser to a saved note. The same boundaries apply when a command, worker or AI tool starts the work.",
		"sections": [
			{
				"id": "start-the-application",
				"title": "Start the application",
				"paragraphs": [
					"At startup the application reads its settings, connects the services it needs and registers routes and job handlers. The application owns these services for the life of the process. A web process and a separate worker each start their own application."
				],
				"links": [
					{
						"label": "App lifecycle",
						"articleId": "app"
					},
					{
						"label": "Configuration",
						"articleId": "config"
					}
				]
			},
			{
				"id": "handle-one-request",
				"title": "Handle one request",
				"paragraphs": [
					"When someone saves a note, the server identifies the caller, validates the input and checks that the note belongs to that caller. The user and request ID belong to this request. Storing either on a shared service can mix up two people using the app at the same time."
				],
				"links": [
					{
						"label": "Build an API",
						"articleId": "guide-api"
					},
					{
						"label": "Authentication",
						"articleId": "auth"
					},
					{
						"label": "Validation",
						"articleId": "validation"
					}
				]
			},
			{
				"id": "save-the-change-and-hand-off-slow-work",
				"title": "Save the change and hand off slow work",
				"paragraphs": [
					"The model defines the fields and their rules. After the save succeeds, a worker can generate a summary. Give it the note ID and the scope it needs to check access again. If a newer edit arrives while the summary runs, check the revision before saving the result.",
					"The Python preview covers the worker and local AI service. A TypeScript, Go or Rust app can own the web request and records, then send work to Python over Redis."
				],
				"links": [
					{
						"label": "Records and fields",
						"articleId": "active-record"
					},
					{
						"label": "Queue",
						"articleId": "queue-overview"
					},
					{
						"label": "AI",
						"articleId": "ai"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/concepts.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	},
	{
		"id": "framework-structure",
		"label": "Framework structure",
		"title": "Framework structure",
		"summary": "Choose the part of the application you want to change. Each link opens the corresponding service or workflow in this edition.",
		"sections": [
			{
				"id": "application-and-services",
				"title": "Application and services",
				"paragraphs": [
					"The application creates and configures the services. A feature brings together the routes, models and jobs for one part of your product. Start here when adding a feature or changing how the app starts."
				],
				"links": [
					{
						"label": "Services and contracts",
						"articleId": "public-contracts"
					},
					{
						"label": "Project layout",
						"articleId": "project-structure"
					},
					{
						"label": "App",
						"articleId": "app"
					},
					{
						"label": "Config",
						"articleId": "config"
					},
					{
						"label": "Sub apps",
						"articleId": "apps"
					}
				]
			},
			{
				"id": "browser-and-server",
				"title": "Browser and server",
				"paragraphs": [
					"The browser displays data and sends requests. The server decides who can perform each action and which fields to return. Use the same checks for browser actions and tools."
				],
				"links": [
					{
						"label": "HTTP",
						"articleId": "guide-api"
					},
					{
						"label": "Validation",
						"articleId": "validation"
					},
					{
						"label": "Auth",
						"articleId": "auth"
					},
					{
						"label": "Security",
						"articleId": "security"
					},
					{
						"label": "URLs",
						"articleId": "url"
					},
					{
						"label": "Server rendering",
						"articleId": "ssr"
					}
				]
			},
			{
				"id": "records-and-files",
				"title": "Records and files",
				"paragraphs": [
					"Models and fields describe records. Migrations change the database schema. Storage owns file contents, while Media organises files for application users."
				],
				"links": [
					{
						"label": "ActiveRecord",
						"articleId": "active-record"
					},
					{
						"label": "Fields",
						"articleId": "fields"
					},
					{
						"label": "Queries",
						"articleId": "queries"
					},
					{
						"label": "Migrations",
						"articleId": "migrations"
					},
					{
						"label": "Cache",
						"articleId": "cache"
					},
					{
						"label": "Storage",
						"articleId": "storage"
					},
					{
						"label": "Media",
						"articleId": "media"
					}
				]
			},
			{
				"id": "work-and-delivery",
				"title": "Work and delivery",
				"paragraphs": [
					"Use a queue for work that must outlive the current request. Events connect code in one process. WebSockets carry updates to connected clients."
				],
				"links": [
					{
						"label": "Queue",
						"articleId": "queue-overview"
					},
					{
						"label": "Scheduler",
						"articleId": "scheduler"
					},
					{
						"label": "Flows",
						"articleId": "flows"
					},
					{
						"label": "Serialization",
						"articleId": "serialization"
					},
					{
						"label": "Events",
						"articleId": "events"
					},
					{
						"label": "WebSockets",
						"articleId": "websocket"
					},
					{
						"label": "Notifications",
						"articleId": "notifications"
					},
					{
						"label": "Mail",
						"articleId": "mail"
					}
				]
			},
			{
				"id": "ai-and-operations",
				"title": "AI and operations",
				"paragraphs": [
					"An agent calls tools that your application exposes. Follow a run from its inputs to its usage, then check the services and workers that carried it out. The Python preview focuses on Redis workers and local AI."
				],
				"links": [
					{
						"label": "Agents and tools",
						"articleId": "ai-agents"
					},
					{
						"label": "Local AI Server",
						"articleId": "ai-server"
					},
					{
						"label": "Usage",
						"articleId": "ai-usage"
					},
					{
						"label": "Billing",
						"articleId": "billing"
					},
					{
						"label": "Health",
						"articleId": "cloud-health"
					},
					{
						"label": "Logging",
						"articleId": "logging"
					},
					{
						"label": "db3 Cloud",
						"articleId": "cloud"
					}
				]
			},
			{
				"id": "inside-a-framework-service",
				"title": "Inside a framework service",
				"paragraphs": [
					"In the TypeScript framework, open `packages/app/src/queue/` to see the pattern. The public entry point is `index.ts`. The service owns its README, contracts and drivers. Read a file in `examples/` alongside the test that imports it in `tests/examples/`. The same division of responsibilities can have different file names in other languages."
				],
				"links": [
					{
						"label": "Queue example",
						"articleId": "example-queue"
					},
					{
						"label": "Testing",
						"articleId": "testing"
					},
					{
						"label": "API reference",
						"articleId": "api-reference"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/framework-structure.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	},
	{
		"id": "philosophy",
		"label": "The db3 philosophy",
		"title": "The db3 philosophy",
		"summary": "Start with what a person wants to do. Give that operation a clear owner and a contract that another developer, a screen or an AI tool can understand.",
		"sections": [
			{
				"id": "one-decision-in-one-place",
				"title": "One decision in one place",
				"paragraphs": [
					"Imagine a user requesting a report from a screen. Later you add a command and an AI tool that request the same report. All three callers should ask the same service whether to offer an immediate download or queue the work. Each caller can present the answer differently. Changing the limit should require one change and one set of behaviour tests."
				],
				"links": [
					{
						"label": "Build the report service",
						"articleId": "add-a-service"
					},
					{
						"label": "Queue",
						"articleId": "queue-overview"
					}
				]
			},
			{
				"id": "make-the-boundaries-visible",
				"title": "Make the boundaries visible",
				"paragraphs": [
					"The main app manages shared resources. A sub app groups a feature's screens, routes and data. A service owns a smaller capability and publishes the operations other code can use. Follow the folders from the feature to its service, then open its contract to see the inputs and results. This is the same route through the code whether a project has two services or a hundred."
				],
				"links": [
					{
						"label": "Framework structure",
						"articleId": "framework-structure"
					},
					{
						"label": "Services and contracts",
						"articleId": "public-contracts"
					}
				]
			},
			{
				"id": "put-knowledge-beside-the-thing-it-describes",
				"title": "Put knowledge beside the thing it describes",
				"paragraphs": [
					"A field knows how its value is validated, stored and presented. A model brings fields together. Your application decides who can read or change that record. Keeping these decisions separate lets a browser and a background worker share the same rules without sharing a request or a user session."
				],
				"links": [
					{
						"label": "Fields",
						"articleId": "fields"
					},
					{
						"label": "ActiveRecord",
						"articleId": "active-record"
					},
					{
						"label": "Authentication",
						"articleId": "auth"
					}
				]
			},
			{
				"id": "keep-the-code-and-the-explanation-together",
				"title": "Keep the code and the explanation together",
				"paragraphs": [
					"A contract names the operation. An example shows a real call. A test checks the result and what happens when an input is wrong. Keep these together so a person or coding agent can follow the same evidence. In this book you can try the export decision, read the exact implementation and see the test that checks its limit."
				],
				"links": [
					{
						"label": "How an app works",
						"articleId": "concepts"
					},
					{
						"label": "Test a request",
						"articleId": "test-a-request"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/philosophy.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	},
	{
		"id": "public-contracts",
		"label": "Services and contracts",
		"title": "Services and contracts",
		"summary": "A service owns one capability. Its contract tells you what to give it, what it promises to do and how to recognise failure. Use the directory to find the guide and public interface for each capability.",
		"sections": [
			{
				"id": "how-the-parts-fit-together",
				"title": "How the parts fit together",
				"paragraphs": [
					"The main app creates shared services and controls their lifetime. A sub app groups the screens, routes and models for a feature. Inside that feature, a smaller service can expose an operation such as requesting a report. Call its public contract so the implementation can change without rewriting every caller.",
					"For example, the TypeScript starter keeps the Social feature in `apps/starter/apps/social/`. Its manifest identifies the feature, `App.ts` connects it to the host, and its client and server directories separate screens from operations. Both Social and the main app can use the same configured Queue and Storage services."
				],
				"links": [
					{
						"label": "Add a service",
						"articleId": "add-a-service"
					},
					{
						"label": "Framework map",
						"articleId": "framework-structure"
					},
					{
						"label": "Sub apps",
						"articleId": "apps"
					},
					{
						"label": "App lifecycle",
						"articleId": "app"
					}
				]
			},
			{
				"id": "find-the-owning-service",
				"title": "Find the owning service",
				"paragraphs": [
					"For a background report, Queue accepts the job and records its attempts. Storage writes the finished file. The application checks who can request or download it. A successful dispatch tells you the job was accepted. Check the result separately before offering the file for download.",
					"In the TypeScript report example the caller sends `reports.write.v1` with `{\"reportId\":\"weekly-v1\"}`. The worker reads `sources/weekly-v1.txt` from Storage and writes `reports/weekly-v1.txt`. If the source is missing, the job fails and Queue can retry it. Repeating the job replaces the same file."
				],
				"links": [
					{
						"label": "Queue",
						"articleId": "queue-overview"
					},
					{
						"label": "Storage",
						"articleId": "storage"
					},
					{
						"label": "Private files",
						"articleId": "guide-files"
					}
				]
			},
			{
				"id": "match-the-language-and-version",
				"title": "Match the language and version",
				"paragraphs": [
					"In TypeScript, use the package export and the declaration for the version you installed. In Go and Rust, compare the example with the public package or crate in your release. A shared workflow can have different method names, arguments and error types. The Python preview covers a smaller set of operations.",
					"For example, a Python worker can receive a standalone Redis job from another language. Both processes must agree on the queue, job name and payload. A TypeScript class name or a local path alone cannot describe the work to a separate process."
				],
				"links": [
					{
						"label": "Serialization",
						"articleId": "serialization"
					},
					{
						"label": "Background work",
						"articleId": "guide-background"
					}
				]
			},
			{
				"id": "confirm-the-behaviour",
				"title": "Confirm the behaviour",
				"paragraphs": [
					"Look for a test that imports the example and checks its result. Change a single input and run it again. When the example uses a simulated provider response, the test verifies how the application handles that response. Check provider availability separately."
				],
				"links": [
					{
						"label": "Test a request",
						"articleId": "test-a-request"
					},
					{
						"label": "Add a service",
						"articleId": "add-a-service"
					},
					{
						"label": "Framework map",
						"articleId": "framework-structure"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/public-contracts.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	},
	{
		"id": "test-a-request",
		"label": "Test a request from end to end",
		"title": "Test a request from end to end",
		"summary": "Start with the result a user can observe. For a note editor, a successful save should be visible on the next read, and a different user should never see that note.",
		"sections": [
			{
				"id": "arrange-a-small-test",
				"title": "Arrange a small test",
				"paragraphs": [
					"Start the same application that serves real requests with a disposable database and isolated storage. Create two users. Save one note as the first user and keep its ID. When the HTTP library supports in-process requests, use them to exercise the routing and validation code without opening a port."
				],
				"links": [
					{
						"label": "Application lifecycle",
						"articleId": "app"
					},
					{
						"label": "HTTP requests",
						"articleId": "guide-api"
					}
				]
			},
			{
				"id": "change-one-condition-at-a-time",
				"title": "Change one condition at a time",
				"paragraphs": [
					"Read the note as its owner, then as the second user. Assert that the second response contains no note text. Try to save a blank title. Read the original note again and check that the failed edit left it unchanged."
				],
				"links": [
					{
						"label": "Request validation",
						"articleId": "validation"
					},
					{
						"label": "Account access",
						"articleId": "auth"
					}
				]
			},
			{
				"id": "follow-background-work",
				"title": "Follow background work",
				"paragraphs": [
					"For a worker, submit one known payload to an isolated queue and run one attempt. Check the receipt and the saved result. Then simulate a retry and verify that a second attempt cannot create a duplicate result. In the Python preview you can use the Redis classifier walkthrough with a fresh prefix for each test.",
					"Close the application and remove the test data even when an assertion fails. Keep the example and the test in the same service so the test imports the code readers see."
				],
				"links": [
					{
						"label": "Queue example",
						"articleId": "example-queue"
					},
					{
						"label": "Testing a workflow",
						"articleId": "guide-testing"
					}
				]
			}
		],
		"sourcePath": "packages/app/src/server/docs/test-a-request.md",
		"packageName": "@db3.ai/app/server",
		"area": "guides",
		"group": "server",
		"includeSourceDocument": false
	}
];
