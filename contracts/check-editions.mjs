import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const [go, rust, ...options] = process.argv.slice(2);
const modes = new Set(options);
const supportedModes = ['--durable', '--database-backup', '--object-storage', '--redis', '--cloud', '--images', '--browser', '--mysql-vectors'];
if (!go || !rust || options.length !== modes.size || options.some(option => !supportedModes.includes(option))) {
	throw new Error('Usage: node contracts/check-editions.mjs GO_CHECKOUT RUST_CHECKOUT ' + supportedModes.map(option => '[' + option + ']').join(' '));
}

const contracts = fileURLToPath(new URL('.', import.meta.url));
const typescript = fileURLToPath(new URL('..', import.meta.url));
const env = {
	...process.env, DB3_CONTRACTS_DIR: contracts,
	DB3_AGENT_EDIT_GO_CHECKOUT: resolve(go), DB3_AGENT_EDIT_RUST_CHECKOUT: resolve(rust),
};
if (modes.has('--cloud') && (!env.DB3_CLOUD_CHECKOUT || !env.DB3_TEST_DATABASE_URL)) {
	throw new Error('--cloud requires DB3_CLOUD_CHECKOUT and DB3_TEST_DATABASE_URL for a disposable database');
}
if (modes.has('--browser') && !env.DB3_TEST_DATABASE_URL) {
	throw new Error('--browser requires DB3_TEST_DATABASE_URL for a disposable database');
}
if (modes.has('--database-backup') && !env.DB3_TEST_DATABASE_URL) {
	throw new Error('--database-backup requires DB3_TEST_DATABASE_URL for a disposable database');
}
if (modes.has('--mysql-vectors') && !env.DB3_TEST_MYSQL_URL) {
	throw new Error('--mysql-vectors requires DB3_TEST_MYSQL_URL for a disposable MySQL server with native vectors');
}
if (modes.has('--images')) {
	for (const setting of ['DB3_CLOUD_CHECKOUT', 'DB3_TEST_GO_IMAGE', 'DB3_TEST_RUST_IMAGE', 'DB3_TEST_DOCKER_CONTEXT']) {
		if (!env[setting]) throw new Error(`--images requires ${setting} for local Docker verification`);
	}
}
if (modes.has('--redis')) {
	if (!env.DB3_TEST_REDIS_URL || !URL.canParse(env.DB3_TEST_REDIS_URL)) {
		throw new Error('--redis requires DB3_TEST_REDIS_URL for a disposable loopback server');
	}
	const redis = new URL(env.DB3_TEST_REDIS_URL);
	if (redis.protocol !== 'redis:' || !['127.0.0.1', '[::1]', 'localhost'].includes(redis.hostname)) {
		throw new Error('--redis requires a disposable Redis or Valkey server on loopback');
	}
	env.TEST_REDIS_URL = env.DB3_TEST_REDIS_URL;
	env.QUEUE_REDIS_URL = env.DB3_TEST_REDIS_URL;
	env.TEST_REDIS_REQUIRED = '1';
	env.DB3_GO_CHECKOUT = resolve(go);
}
if (modes.has('--durable')) {
	for (const name of ['DATABASE_URL', 'DB3_TEST_DSN', 'DB3_TEST_DATABASE_URL']) {
		if (!env[name]) throw new Error(`--durable requires ${name} for a disposable database`);
	}
	env.DB_CONNECTION = 'mariadb';
	delete env.OPENAI_API_KEY;
	delete env.DB3_AI_API_KEY;
	delete env.DB3_NOTES_COMPACT_AFTER_TOKENS;
	delete env.DB3_NOTES_CONTEXT_WINDOW_TOKENS;
	delete env.DB3_NOTES_WEB_SEARCH_MAX_CALLS;
	delete env.DB3_NOTES_FILE_SEARCH_STORE;
	delete env.DB3_NOTES_WORKSPACE_IMAGE_TOOL;
	env.DB3_DEMO_AI_MODE = 'simulated';
}
const sections = Object.values(JSON.parse(readFileSync(new URL('sections.json', import.meta.url), 'utf8')));
for (const file of [resolve(typescript, 'apps/starter/README.md'), resolve(go, 'README.md'), resolve(rust, 'docs/EDITION.md')]) {
	const guide = readFileSync(file, 'utf8').split(/^## /m).slice(1);
	const headings = guide.map(section => section.split(/\r?\n/, 1)[0]);
	if (JSON.stringify(headings) !== JSON.stringify(sections.map(section => section.label))) {
		throw new Error(`Documentation sections do not match the shared order in ${file}`);
	}
	for (const [index, section] of sections.entries()) {
		if (!section.guideHeadings) continue;
		const guideHeadings = [...guide[index].matchAll(/^### (.+)$/gm)].map(match => match[1]);
		const sharedHeadings = guideHeadings.filter(heading => section.guideHeadings.includes(heading));
		if (JSON.stringify(sharedHeadings) !== JSON.stringify(section.guideHeadings)) {
			throw new Error(`${section.label} guide headings do not match the shared order in ${file}`);
		}
		for (const [parent, expected] of Object.entries(section.guideSubheadings ?? {})) {
			const block = guide[index].split(/^### /m).slice(1).find(part => part.split(/\r?\n/, 1)[0] === parent);
			const headings = [...(block ?? '').matchAll(/^#### (.+)$/gm)].map(match => match[1]);
			const shared = headings.filter(heading => expected.includes(heading));
			if (JSON.stringify(shared) !== JSON.stringify(expected)) {
				throw new Error(`${parent} guide subheadings do not match the shared order in ${file}`);
			}
		}
	}
}
const checks = [
	['Native edition documentation snapshots', typescript, process.execPath, ['contracts/stage-edition-docs.mjs', resolve(go), resolve(rust), '--check']],
	['Request-scoped lookups across editions', typescript, process.execPath, [
		'contracts/test-request-context.mjs', resolve(go), resolve(rust), ...(modes.has('--durable') ? ['--notes'] : []),
	]],
	['Pinned TypeScript local storage MIME catalogue', typescript, process.execPath, ['contracts/sync-storage-mime.mjs', resolve(go), resolve(rust)]],
	['Pinned TypeScript storage path Unicode ranges', typescript, process.execPath, ['contracts/sync-storage-path-unicode.mjs', resolve(go), resolve(rust)]],
	['Named disk discovery and custom providers across editions', typescript, process.execPath, [
		'contracts/test-storage-inventory.mjs', resolve(go), resolve(rust), ...(modes.has('--durable') ? ['--notes'] : []),
	]],
	['TypeScript events and readiness', resolve(typescript, 'packages/app'), process.execPath, [
		'../../node_modules/vitest/vitest.mjs', 'run', 'src/events/tests/Events.test.ts',
		'src/health/tests/Health.test.ts', 'src/health/tests/fastify.test.ts',
	]],
	['Go events and readiness', resolve(go), 'go', ['test', '-count=1', './events', './health']],
	['Rust events and readiness', resolve(rust), 'cargo', [
		'test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', '--',
		'events::tests', 'health::tests', 'http::tests::health_route_reports_unhealthy_components',
	]],
	['Agent Skills source', typescript, process.execPath, ['scripts/build-skills.mjs', '--check']],
	['Native Agent Skills snapshots', typescript, process.execPath, ['--import', 'tsx', 'contracts/sync-agent-skills.mjs', resolve(go), resolve(rust), '--check']],
	['TypeScript Agent Skills', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/agent-skills.test.ts']],
	['Go Agent Skills', resolve(go), 'go', ['test', '-count=1', './ai', '-run', '^TestSharedAgentSkills$']],
	['Coding workspace skills across editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-workspace-skills.mjs', resolve(go), resolve(rust),
	]],
	['Native Vite launcher copies', typescript, process.execPath, ['contracts/sync-native-development.mjs', resolve(go), resolve(rust), '--check']],
	['Notes browser account assets', typescript, process.execPath, ['contracts/sync-notes-recovery-page.mjs', resolve(go), resolve(rust), '--check']],
	['Notes browser assistant assets', typescript, process.execPath, ['contracts/sync-notes-assistant.mjs', resolve(go), resolve(rust), '--check']],
	['Notes browser push assets', typescript, process.execPath, ['--import', 'tsx', 'contracts/sync-notes-push.mjs', resolve(go), resolve(rust), '--check']],
	['Notes room assets and packaged WebSocket client', typescript, process.execPath, ['contracts/sync-notes-rooms.mjs', resolve(go), resolve(rust), '--check']],
	['Notes packaged feature browser assets', typescript, process.execPath, ['contracts/sync-native-feature-browser.mjs', resolve(go), resolve(rust), '--check']],
	['Notes public guide copy', typescript, process.execPath, ['contracts/sync-notes-guide.mjs', resolve(go), resolve(rust), '--check']],
	['TypeScript document head', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/document-head.test.ts']],
	['Go document head', resolve(go), 'go', ['test', '-count=1', './server', '-run', '^TestSharedDocumentHead$']],
	['Rust document head', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_document_head_contract', '--', '--ignored']],
	['TypeScript Vite SSR asset links', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/vite-ssr-assets.test.ts']],
	['Go Vite SSR asset links', resolve(go), 'go', ['test', '-count=1', './server', '-run', '^TestSharedViteSSRManifest$']],
	['Rust Vite SSR asset links', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_vite_ssr_manifest_contract', '--', '--ignored']],
	['TypeScript view links', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/view-links.test.ts']],
	['Go view links', resolve(go), 'go', ['test', '-count=1', './views', '-run', '^TestSharedViewLinks$']],
	['Rust view links', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_view_links_contract', '--', '--ignored']],
	['Pinned cl100k vocabulary', typescript, process.execPath, ['contracts/generate-cl100k.mjs', resolve(go), resolve(rust), '--check']],
	['Pinned TypeScript provider pricing and native snapshots', typescript, process.execPath, ['--import', 'tsx', 'contracts/sync-provider-pricing.mjs', resolve(go), resolve(rust), '--check']],
	['Go provider pricing', resolve(go), 'go', ['test', '-count=1', './ai', '-run', '^Test(SharedProviderPricing|ProviderUsagePricesTheObservedAccount|HostedCostKeepsThePricedPortion)$']],
	['Rust provider pricing', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'pricing_tests']],
	['TypeScript embedding passages', typescript, process.execPath, ['--import', 'tsx', 'contracts/generate-embedding-passages.mjs', '--check']],
	['Go embedding passages', resolve(go), 'go', ['test', '-count=1', './ai', '-run', '^TestSharedEmbeddingPassages$']],
	['Rust embedding passages', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_embedding_passages']],
	['TypeScript provider budget', resolve(typescript, 'packages/app'), process.execPath, [
		'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', 'src/ai/tests/providerBudgetFetch.test.ts',
	]],
	['Go provider budget', resolve(go), 'go', ['test', '-count=1', './ai', '-run', '^TestSharedProviderBudget$']],
	['Rust provider budget', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_provider_budget']],
	['Mail environment configuration across editions', typescript, process.execPath, [
		'contracts/test-mail-environment.mjs', resolve(go), resolve(rust),
	]],
	['Queue job source generation across editions', typescript, process.execPath, [
		'contracts/test-queue-job-generation.mjs', resolve(go), resolve(rust), ...(modes.has('--durable') ? ['--durable'] : []),
	]],
	['Installed agent instructions across editions', typescript, process.execPath, [
		'contracts/test-agent-instruction-scaffold.mjs', resolve(go), resolve(rust), ...(modes.has('--durable') ? ['--packaged'] : []),
	]],
	['TypeScript', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/security.test.ts', 'contracts/tests/fields.test.ts', 'contracts/tests/cache-memory.test.ts', 'contracts/tests/flow-graph.test.ts', 'contracts/tests/totp.test.ts', 'contracts/tests/defined-agents.test.ts']],
	['TypeScript configuration', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/config.test.ts']],
	['TypeScript memory cache ownership', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/cache-value-ownership.test.ts']],
	['Portable cache keys across editions', typescript, process.execPath, [
		'contracts/test-portable-cache-keys.mjs', resolve(go), resolve(rust),
		...(modes.has('--redis') ? ['--redis'] : []),
	]],
	['Go configuration', resolve(go), 'go', ['test', '-count=1', './config']],
	['TypeScript database connection settings', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/database-connection.test.ts']],
	['Go database connection settings', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^(TestSharedConnectionSettings|TestNativeDSNOverride)$']],
	['Rust database connection settings', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'db_connection',
		'shared_database_connection_settings', '--', '--ignored']],
	['TypeScript database vector dialects', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/vector-dialects.test.ts']],
	['Go database vector dialects', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^TestSharedVectorDialect$']],
	['Shared application URLs', typescript, process.execPath, [
		'contracts/test-request-context.mjs', resolve(go), resolve(rust), '--application-links',
	]],
	['Notes application key setup', typescript, process.execPath, ['contracts/test-notes-application-key.mjs', resolve(go), resolve(rust)]],
	['Go', resolve(go), 'go', ['test', '-count=1', '-v', './security', './db', './cache', './flows', './auth', '-run', '^Test(Security|Field|CacheMemory|FlowGraph|FlowGraphRun|TOTP)Contract$']],
	['Go configured memory cache values', resolve(go), 'go', ['test', '-count=1', './cache', '-run', '^TestConfiguredMemoryValueSizes$']],
	['Go value-derived memory cache', resolve(go), 'go', ['test', '-count=1', './cache', '-run', '^Test(SharedMemoryValuePolicy|RefreshPolicyMayInvalidateItsHit)$']],
	['Go memory cache invalidation', resolve(go), 'go', ['test', '-count=1', './cache', '-run', '^TestSharedMemoryCacheInvalidation$']],
	['Go memory cache ownership', resolve(go), 'go', ['test', '-count=1', './cache', '-run', '^Test(SharedMemoryValueOwnership|SharedValueEditFailure)$']],
	['Rust', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--lib', 'shared_', '--', '--ignored']],
	['Rust memory cache policies', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'cache_value_policy', 'shared_memory_', '--', '--ignored']],
	['Rust memory cache ownership', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'cache_value_ownership', '--', '--include-ignored']],
	['TypeScript schedule calendars', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/scheduler.test.ts']],
	['Go schedule calendars', resolve(go), 'go', ['test', '-count=1', './scheduler', '-run', '^TestSchedulerCalendarContract$']],
	['Go spreadsheet pages', resolve(go), 'go', ['test', '-count=1', './media', '-run', '^TestSpreadsheetRowsContract$']],
	['Go guarded outbound HTTP', resolve(go), 'go', ['test', '-count=1', './network']],
	['TypeScript request validation', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/request-validation.test.ts']],
	['Go request validation and model policy', resolve(go), 'go', ['test', '-count=1', './validation', './db', '-run', '^Test(RequestValidationContract|InvalidRuleConfiguration|ModelValidationRules)$']],
	['Rust request validation', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_request_validation', '--', '--ignored']],
	['TypeScript serialized state contract', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/serialization.test.ts']],
	['Go serialized state contract', resolve(go), 'go', ['test', '-count=1', './serialization', '-run', '^TestSharedSerializationContract$']],
	['Rust serialized state contract', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'serializer_wire', 'shared_serialization', '--', '--exact', '--ignored']],
	['TypeScript Web Push', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/web-push.test.ts']],
	['Go Web Push', resolve(go), 'go', ['test', '-count=1', './push', '-run', '^TestWebPushCryptoContract$']],
	['Rust Web Push', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'web-push', '--lib', 'shared_web_push_crypto_contract', '--', '--ignored']],
	['Rust spreadsheet pages', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'spreadsheet-xlsx', '--test', 'spreadsheet_rows']],
	['Rust spreadsheet pages with XLSX disabled', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'spreadsheet_rows']],
	['Go database field settings', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^TestSharedFieldSettings$']],
	['Rust database field settings', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'db_field_settings', '--', '--ignored']],
	['TypeScript database projections', resolve(typescript, 'packages/app'), process.execPath, [
		'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', 'src/db/tests/active-projection.test.ts',
	]],
	['Go database projections', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^TestSharedProjections$']],
	['Rust database projections', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'shared_database_projections', '--', '--ignored']],
	['Go file agent definitions and overrides', resolve(go), 'go', ['test', '-count=1', './apps/notes', '-run', '^TestDefinedAgent(Files|Edits|Overrides)Contract$']],
	['Rust file agent definitions', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-demo', '--test', 'defined_agents', 'shared_defined_agent_files', '--', '--ignored']],
	['File agent editing across editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-agent-definition-edits.mjs', resolve(go), resolve(rust),
	]],
];
if (modes.has('--durable')) {
	checks.push(
		['Numeric model fields and generated primary keys across editions', typescript, process.execPath, [
			'contracts/test-numeric-model-fields.mjs', resolve(go), resolve(rust),
		]],
		['Choice fields and Cloud metadata across editions', typescript, process.execPath, [
			'contracts/test-choice-fields.mjs', resolve(go), resolve(rust),
		]],
		['Text UUID model fields across editions', typescript, process.execPath, [
			'contracts/test-uuid-fields.mjs', resolve(go), resolve(rust),
		]],
		['Native and text-backed JSON model fields across editions', typescript, process.execPath, [
			'contracts/test-json-fields.mjs', resolve(go), resolve(rust),
		]],
		['JSON-backed string list fields across editions', typescript, process.execPath, [
			'contracts/test-list-fields.mjs', resolve(go), resolve(rust),
		]],
		['URL model fields across editions', typescript, process.execPath, [
			'contracts/test-url-fields.mjs', resolve(go), resolve(rust),
		]],
		['String and long-text model fields across editions', typescript, process.execPath, [
			'contracts/test-text-fields.mjs', resolve(go), resolve(rust),
		]],
		['Email model fields across editions', typescript, process.execPath, [
			'contracts/test-email-fields.mjs', resolve(go), resolve(rust),
		]],
		['ULID model fields across editions', typescript, process.execPath, [
			'contracts/test-ulid-fields.mjs', resolve(go), resolve(rust),
		]],
		['UTC timestamp model fields across editions', typescript, process.execPath, [
			'contracts/test-timestamp-fields.mjs', resolve(go), resolve(rust),
		]],
		['Record update validation across editions', typescript, process.execPath, [
			'contracts/test-validation-fields.mjs', resolve(go), resolve(rust),
		]],
		['Password model fields across editions', typescript, process.execPath, [
			'contracts/test-password-fields.mjs', resolve(go), resolve(rust),
		]],
		['Encrypted JSON schema and storage across editions', typescript, process.execPath, [
			'contracts/test-encrypted-json.mjs', resolve(go), resolve(rust),
		]],
		['Relationship fields and database actions across editions', typescript, process.execPath, [
			'contracts/test-link-fields.mjs', resolve(go), resolve(rust),
		]],
		['Native vector storage on MariaDB across editions', typescript, process.execPath, [
			'contracts/test-vector-storage.mjs', resolve(go), resolve(rust),
		]],
		['Notes metering and invoice previews across editions', typescript, process.execPath, [
			'contracts/test-notes-usage.mjs', resolve(go), resolve(rust),
		]],
		['Notes invoice collection across editions', typescript, process.execPath, [
			'contracts/test-notes-invoices.mjs', resolve(go), resolve(rust),
		]],
		['Notes hosted Stripe setup and resilient invoice collection across editions', typescript, process.execPath, [
			'contracts/test-notes-stripe-invoicing.mjs', resolve(go), resolve(rust),
		]],
		['Notes Stripe credit pack fulfillment and reversals across editions', typescript, process.execPath, [
			'contracts/test-notes-stripe-packs.mjs', resolve(go), resolve(rust),
		]],
		['Notes saved-card credit pack collection across editions', typescript, process.execPath, [
			'contracts/test-notes-saved-card-packs.mjs', resolve(go), resolve(rust),
		]],
		['Notes automatic wallet top-ups across editions', typescript, process.execPath, [
			'contracts/test-notes-auto-top-ups.mjs', resolve(go), resolve(rust),
		]],
		['Notes billing plans and first-month Checkout across editions', typescript, process.execPath, [
			'contracts/test-notes-billing-plans.mjs', resolve(go), resolve(rust),
		]],
		['Notes billing standing and spending across editions', typescript, process.execPath, [
			'contracts/test-notes-billing-standing.mjs', resolve(go), resolve(rust),
		]],
		['Notes signed Stripe billing webhooks across editions', typescript, process.execPath, [
			'contracts/test-notes-billing-webhook.mjs', resolve(go), resolve(rust),
		]],
		['Notes prepaid credit wallets across editions', typescript, process.execPath, [
			'contracts/test-notes-credits.mjs', resolve(go), resolve(rust),
		]],
		['Notes recurring credit allowances across editions', typescript, process.execPath, [
			'contracts/test-notes-allowances.mjs', resolve(go), resolve(rust),
		]],
		['Notes live MariaDB schema inspection across editions', typescript, process.execPath, [
			'contracts/test-notes-schema-inspection.mjs', resolve(go), resolve(rust),
		]],
		['Notes password change, suspension and verified recovery across editions', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-password-suspension.mjs', resolve(go), resolve(rust),
		]],
		['TypeScript queued schedules and operators', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/scheduler/tests/Scheduler.integration.test.ts', 'src/scheduler/tests/createSchedulerCommands.integration.test.ts',
			'src/apps/tests/Apps.test.ts', 'src/apps/tests/Plugins.test.ts',
		]],
		['Go queued schedules and operators', resolve(go), 'go', ['test', '-count=1', './scheduler', '-run', '^TestScheduled(QueueLifecycle|DispatchRollback|OperationsContract)$']],
		['Go app lifecycle and scheduled-work retirement', resolve(go), 'go', ['test', '-count=1', './apps']],
		['TypeScript scheduled retained runs', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-scheduled-recorded.mjs',
		]],
		['Go Notes app expansion and authored reversal', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-go-notes-expansion.mjs', resolve(go),
		]],
		['Rust schedules, app lifecycle and scoped plugins', resolve(rust), 'cargo', [
			'test', '--locked', '-p', 'db3-app', '--no-default-features',
			'--test', 'scheduler_runtime', '--test', 'app_installation', '--test', 'app_hooks', '--test', 'app_plugins', '--', '--include-ignored',
		]],
		['Notes scoped activation and online app management', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-workspaces.mjs', resolve(go), resolve(rust),
		]],
		['Notes encrypted workspace integrations and memo email', typescript, process.execPath, [
			'contracts/test-notes-workspace-integration.mjs', resolve(go), resolve(rust),
		]],
		['Notes Vite development and live source updates', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-vite-development.mjs', resolve(go), resolve(rust), '--native-reload',
			...(modes.has('--browser') ? ['--browser'] : []),
		]],
		['Native development build ordering', typescript, process.execPath, ['--test', 'contracts/tests/native-development-web.test.mjs']],
		['Notes queued workspace files and hosted images', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-workspace-agent.mjs', resolve(go), resolve(rust),
		]],
		['Notes scheduled and direct queue submission', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust),
		]],
		['Notes workflow catalogue and scheduler console', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-workflow-catalogue.mjs', resolve(go), resolve(rust),
		]],
		['Notes combined server and MariaDB worker recovery', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--database-outage',
		]],
		['Notes batches and chains over MariaDB', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--composed',
		]],
		['Notes waiting delivery cancellation over MariaDB', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--cancelled',
		]],
		['Notes job run history retention', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-job-run-retention.mjs', resolve(go), resolve(rust),
		]],
		['Native packaged Notes consumers', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-native-consumers.mjs', resolve(go), resolve(rust),
		]],
		['TypeScript npm feature app lifecycle', typescript, process.execPath, [
			'--test', 'scripts/tests/framework-app-consumer.test.mjs',
		]],
		['Native Web Push subscription and delivery', typescript, process.execPath, ['contracts/test-web-push.mjs', resolve(go), resolve(rust)]],
		['TypeScript Web Push delivery and client', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', 'src/push/tests/',
		]],
		['TypeScript managed spreadsheet pages', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', 'src/media/tests/MediaRows.test.ts',
		]],
		['TypeScript migration upgrade and reversal', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/db/tests/migration-upgrade.integration.test.ts', 'src/apps/tests/AppsRollback.test.ts',
		]],
		['TypeScript imported migration baseline and rollback fence', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/db/tests/database-migrations.test.ts', '-t', 'replays a generated TypeScript initial migration',
		]],
		['Go migration planning, upgrade and recovery', resolve(go), 'go', ['test', '-count=1', './db/migrations']],
		['Rust migration upgrade and reversal', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'app_rollback', '--', '--include-ignored']],
		['Rust managed media without codecs', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'media_runtime']],
		['Rust managed media with codecs', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'image-processing', '--test', 'media_runtime']],
		['TypeScript model-driven schema generation', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/db/tests/schema-generation.integration.test.ts', 'src/db/tests/field-settings.test.ts', 'src/db/tests/table-files.test.ts',
		]],
		['Go model-driven schema generation', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^Test(SharedGeneratedSchema|GeneratedLinkedSchema|SharedTableDesignFiles|SharedDesignedTableMigrations)$']],
		['Rust model-driven schema generation', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'db_schema', '--', '--include-ignored']],
		['Notes generated model migration releases across editions', typescript, process.execPath, [
			'contracts/test-notes-model-migrations.mjs', resolve(go), resolve(rust),
		]],
		['Notes feature-owned model migrations across editions', typescript, process.execPath, [
			'contracts/test-notes-app-migrations.mjs', resolve(go), resolve(rust),
		]],
		['Notes scripting console across editions', typescript, process.execPath, [
			'contracts/test-notes-script-console.mjs', resolve(go), resolve(rust),
		]],
		['Notes route reference, file transfers and scoped MCP tools across editions', typescript, process.execPath, [
			'contracts/test-notes-route-tools.mjs', resolve(go), resolve(rust), '--images',
		]],
		['Notes app route tools in queued agents across editions', typescript, process.execPath, [
			'contracts/test-notes-agent-routes.mjs', resolve(go), resolve(rust),
		]],
		['Notes migration adoption across editions', typescript, process.execPath, [
			'contracts/test-notes-migration-baseline.mjs', resolve(go), resolve(rust),
		]],
		['Notes query monitoring and Devtools delivery across editions', typescript, process.execPath, [
			'contracts/test-notes-query-monitor.mjs', resolve(go), resolve(rust),
		]],
		['Notes joined read models across editions', typescript, process.execPath, [
			'contracts/test-notes-projections.mjs', resolve(go), resolve(rust),
		]],
		['TypeScript serialized record restoration', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/serialization/tests/ActiveRecordSerializer.integration.test.ts',
		]],
		['Go serialized record restoration', resolve(go), 'go', ['test', '-count=1', './serialization', '-run', '^TestSharedSerializationRecords$']],
		['Rust serialized record restoration', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'serializer_records']],
		['Bounded serialized record restoration across editions', typescript, process.execPath, [
			'contracts/test-serialization-restoration.mjs', resolve(go), resolve(rust),
		]],
		['Native Notes offline table design plans', typescript, process.execPath, [
			'contracts/test-native-table-design-plans.mjs', resolve(go), resolve(rust),
		]],
		['Native Notes table design releases and staged retirement', typescript, process.execPath, [
			'contracts/test-native-table-design-release.mjs', resolve(go), resolve(rust),
		]],
		['TypeScript relation and trash lifecycle', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/db/tests/record-lifecycle.integration.test.ts',
		]],
		['Go persisted record fields, vectors and transactions', resolve(go), 'go', ['test', '-count=1', './db', '-run', '^Test(PersistedRecordContract|SharedRecordLifecycle|NativeVectorQuery)$']],
		['Rust relation and trash lifecycle', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'db_query_lifecycle', 'shared_record_lifecycle', '--', '--ignored']],
		['Rust native record field storage and vectors', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'field_storage', '--', '--include-ignored']],
		['TypeScript durable flows', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/flows/tests/FlowGraph.integration.test.ts', 'src/flows/tests/FlowTriggers.integration.test.ts',
		]],
		['TypeScript queue retry policy, expiry, replay and history retention', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/queue/tests/drivers/DatabaseQueueDriver.integration.test.ts', 'src/queue/tests/pruneJobRuns.test.ts', 'src/queue/tests/RunnableJob.test.ts',
		]],
		['Go durable queue contracts', resolve(go), 'go', ['test', '-count=1', './queue', '-run', '^Test(MariaDBDispatchAndLease|SharedQueueReplay|SharedJobRunRetention|SharedRecordedJobRunLifecycle|RecordedJobRunLeaseRecovery|RecordedJobRunCancelsChildren|NamedRecordedDispatch|QueueChainCommitsSuccessorsWithThePrecedingLease|BatchReturnsAcknowledgedPrefix)$']],
		['Rust queue retry policy, expiry, replay and history retention', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'queue_runtime']],
		['Go durable flows', resolve(go), 'go', ['test', '-count=1', '-v', './flows', '-run', '^TestDurableFlowGraph$']],
		['Rust durable flows', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'flows_graph_runtime', '--', '--ignored']],
		['TypeScript Notes', resolve(typescript, 'apps/starter'), process.execPath, [
			'--import', '../../packages/app/scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'--configLoader', 'runner', 'tests/workflows.test.ts', 'tests/conversations.test.ts', 'tests/passwordRecovery.test.ts', 'tests/authProviders.test.ts', 'tests/twoFactor.test.ts',
		]],
		['TypeScript account merge, credential deadlines and bearer scope', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/auth/tests/mergeUsers.test.ts', 'src/auth/tests/sessionRevocation.test.ts',
		]],
		['Go account merge contract', resolve(go), 'go', ['test', '-count=1', './auth', '-run', '^TestAccountMergeContract$']],
		['Rust account merge contract', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'auth_runtime', 'shared_account_merge', '--', '--ignored']],
		['Go account session history and trusted issuance', resolve(go), 'go', ['test', '-count=1', './auth', '-run', '^Test(SessionDeviceHistory|ProviderMetadataHydratesIdentity|TrustedSessionIssuance|SharedSessionDeadlines|SharedAuthRequestScope)$']],
		['Go recovery proof deadlines', resolve(go), 'go', ['test', '-count=1', './auth', '-run', '^TestSharedPasswordResetDeadlines$']],
		['Rust account session history', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'registers_hashes_and_revokes_account_sessions_without_leaking_secrets']],
		['Rust credential deadlines across schema expansion', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'auth_expiry_expansion_preserves_legacy_rows']],
		['Rust shared bearer deadlines', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'shared_session_deadlines', '--', '--ignored']],
		['Rust shared bearer scope', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'shared_auth_request_scope', '--', '--ignored']],
		['Rust shared recovery proof deadlines', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'shared_password_reset_deadlines', '--', '--ignored']],
		['Go declared sign-in providers', resolve(go), 'go', ['test', '-count=1', './auth', '-run', '^TestConfiguredProviderRegistry$']],
		['Rust declared sign-in providers', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'auth_runtime', 'configured_provider_registry_preserves_existing_accounts']],
		['Go Notes', resolve(go), 'go', ['test', '-count=1', './apps/notes', '-run', '^Test(OwnedNotes|NotesConversations|NotesDocuments|NotesCompaction|DefinedNotesAgent|PasswordRecovery|AuthProviders|TwoFactor)$']],
		['TypeScript past conversation reader policy', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/ai/tests/pastConversations.integration.test.ts',
		]],
		['Go durable agent admission, history, usage and queue', resolve(go), 'go', ['test', '-count=1', './ai', '-run', '^Test(DurableConversationFencing|ConversationAttention|PastConversationFamily|AgentFamilyAdmission|QueuedConversation|RegisteredQueuedAgent|ChatProviderUsage|ChatProviderContextLimit|ChatProviderUserImage|ChatProviderStreamsDocuments|ResponsesCompactionStream)']],
		['Rust past conversation reader policy', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'ai_runtime', 'past_conversation_family_requires_exact_membership_and_reader_policy']],
		['Rust durable conversation attention', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--test', 'ai_runtime', 'approval_attention_is_scoped_and_idempotent']],
		['Rust document provider account isolation', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--lib', 'ai::tests::document_tests']],
		['Rust native compaction stream', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--lib', 'responses_stream_retains_private_compaction_items']],
		['Rust Notes', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-demo', '--test', 'demo_application']],
		['Rust Notes API and worker without Vue or image codecs', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-demo', '--no-default-features', '--test', 'demo_application']],
		['Rust file agent run', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-demo', '--test', 'defined_agents', 'shared_defined_agent_run', '--', '--ignored']],
		['Notes agent console in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-agent-run.mjs', resolve(go), resolve(rust)]],
		['Notes coding tools and history in all editions', typescript, process.execPath, ['contracts/test-notes-coding-editor.mjs', resolve(go), resolve(rust)]],
		['Notes queued agent constructors across editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-queued-state.mjs', resolve(go), resolve(rust)]],
		['Provider capacity across Notes workers in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-provider-capacity.mjs', resolve(go), resolve(rust)]],
		['Notes provider selection, hosted web and file search, and credit settlement', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-provider-failover.mjs', resolve(go), resolve(rust)]],
		['Notes provider inactivity, progress and replay boundary', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-provider-failover.mjs', resolve(go), resolve(rust), '--inactivity',
		]],
		['Durable provider budget across Notes web and workers', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-provider-budget.mjs', resolve(go), resolve(rust)]],
		['Notes direct summaries and paged history, embedding recovery and ranking, and image storage in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-generation.mjs', resolve(go), resolve(rust)]],
		['Notes scoped defensive security review in all editions', typescript, process.execPath, ['contracts/test-notes-security-review.mjs', resolve(go), resolve(rust)]],
		['Notes startup configuration and restart in all editions', typescript, process.execPath, ['contracts/test-notes-config.mjs', resolve(go), resolve(rust)]],
		['Notes per-process memory cache ownership in all editions', typescript, process.execPath, ['contracts/test-notes-cache-ownership.mjs', resolve(go), resolve(rust)]],
		['Notes scoped media folders and placements in all editions', typescript, process.execPath, ['contracts/test-notes-media-tree.mjs', resolve(go), resolve(rust)]],
		['Go media tree migration over stored files', resolve(go), 'go', ['test', '-count=1', './media', '-run', '^TestMediaTreeUpgrade$']],
		['Notes skills, earlier conversation tools and post-turn summaries in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-past-conversations.mjs', resolve(go), resolve(rust)]],
		['Private image previews, reconstructed uploads and disposable storage in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-image-variants.mjs', resolve(go), resolve(rust)]],
		['Notes linked imports, request limits and HTTP shutdown', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-link-import.mjs', resolve(go), resolve(rust)]],
		['Notes create and patch validation in all editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-request-validation.mjs', resolve(go), resolve(rust)]],
		['Notes HTTP failure references and database recovery across editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-http-errors.mjs', resolve(go), resolve(rust)]],
		['Notes configured log destinations across editions', typescript, process.execPath, ['--import', 'tsx', 'contracts/test-notes-logging.mjs', resolve(go), resolve(rust)]],
		['TypeScript HTTP error response boundary', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run',
			'src/server/tests/registerHttpErrorHandler.test.ts',
		]],
		['Go HTTP error response boundary', resolve(go), 'go', ['test', '-count=1', './server', '-run', '^TestHTTPErrorBoundary']],
		['Rust HTTP error response boundary', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--lib', 'http::error_tests']],
		['Go WebSocket endpoints and relays', resolve(go), 'go', ['test', '-count=1', './websocket']],
		['Go inbox acceptance and savepoint', resolve(go), 'go', ['test', '-count=1', './inapp']],
		['Go notification channel retry', resolve(go), 'go', ['test', '-count=1', './notifications']],
		['Go mail provider requests and refusals', resolve(go), 'go', ['test', '-count=1', './mail']],
		['Rust inbox acceptance and upgrade', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'in_app_runtime', '--test', 'notification_runtime']],
		['Notes realtime, rooms, inbox and private attachments in all editions', typescript, process.execPath, ['contracts/test-notes-realtime.mjs', resolve(go), resolve(rust),
			...(modes.has('--object-storage') ? ['--named-disks'] : []), ...(modes.has('--redis') ? ['--redis'] : []),
			...(modes.has('--browser') ? ['--browser'] : [])]],
		['Rust durable agent admission and queue', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--test', 'ai_queued']],
	);
	if (modes.has('--redis')) {
		checks.push(
			['Rust recorded Redis lifecycle', resolve(rust), 'cargo', [
				'test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'redis-queue',
				'--test', 'queue_runtime', 'shared_recorded_redis_lifecycle',
			]],
			['Recorded Notes summary over Redis', typescript, process.execPath, [
				'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--recorded-redis',
			]],
			['Notes batches and chains over Redis', typescript, process.execPath, [
				'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--composed-redis',
			]],
		['Notes mixed-edition Redis chain recovery', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--mixed-redis-chain',
		]],
			['Notes waiting delivery cancellation over Redis', typescript, process.execPath, [
				'--import', 'tsx', 'contracts/test-notes-scheduler.mjs', resolve(go), resolve(rust), '--cancelled-redis',
			]],
		);
	}
}
if (modes.has('--browser')) {
	checks.push(['Notes authenticated browser proxy in all editions', typescript, process.execPath,
		['--import', 'tsx', 'contracts/test-notes-browser-proxy.mjs', resolve(go), resolve(rust)]]);
	checks.push(['Notes computer tool and safety review in all editions', typescript, process.execPath,
		['--import', 'tsx', 'contracts/test-notes-computer.mjs', resolve(go), resolve(rust)]]);
	checks.push(['Notes private rendered page capture in all editions', typescript, process.execPath,
		['--import', 'tsx', 'contracts/test-notes-page-capture.mjs', resolve(go), resolve(rust)]]);
}
if (modes.has('--browser') && !modes.has('--durable')) {
	checks.push(['Notes collaborative rooms in the browser', typescript, process.execPath,
		['contracts/test-notes-realtime.mjs', resolve(go), resolve(rust), '--browser']]);
}
if (modes.has('--durable') || modes.has('--browser')) {
	checks.push(['Native registry feature lifecycle and browser resources', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-native-feature-packages.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Notes public and owner-scoped server rendering in all editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-page.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Notes Web Push enrollment and worker delivery', typescript, process.execPath, [
		'contracts/test-notes-push.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Notes recovery and live conversation reconnect across editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-context-limit.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Notes agent attention and unread-gated delivery in all editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-agent-attention.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Signed Google sign-in and Notes account merge in all editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-google.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Database connection setup and UTC sessions', typescript, process.execPath, [
		'contracts/test-database-pool.mjs', resolve(go), resolve(rust),
	]]);
	checks.push(['Notes password recovery through simulated mail in all editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-recovery-mail.mjs', resolve(go), resolve(rust), '--key-file',
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
	checks.push(['Notes identity fields, device sessions and durable revocation in all editions', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-sessions.mjs', resolve(go), resolve(rust),
		...(modes.has('--browser') ? ['--browser'] : []),
	]]);
}
if (modes.has('--object-storage')) {
	checks.push(
		['Named local and S3 storage in all editions', typescript, process.execPath, [
			'--import', 'tsx', 'contracts/test-storage-s3.mjs', resolve(go), resolve(rust), ...(modes.has('--durable') ? ['--notes'] : []),
		]],
	);
	if (modes.has('--durable')) {
		checks.push(['Public and private Notes media on local and S3 disks', typescript, process.execPath, [
			'contracts/test-notes-media-visibility.mjs', resolve(go), resolve(rust),
		]]);
	}
}
if (modes.has('--redis')) {
	checks.push(
		['TypeScript shared Redis cache', typescript, process.execPath, ['--import', 'tsx', '--test', 'contracts/tests/cache-redis.test.ts']],
		['Go shared Redis cache', resolve(go, 'cache/redis'), 'go', ['test', '-mod=readonly', '-count=1', './...']],
		['Rust shared Redis cache', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--features', 'redis-integration', '--test', 'cache_redis', '--', '--include-ignored', '--skip', 'shared_redis_failure_policy']],
		['Rust Redis cache policies', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--features', 'redis-integration', '--test', 'cache_value_policy', 'shared_redis_', '--', '--ignored']],
		['Shared Redis cache failure policies', typescript, process.execPath, ['contracts/test-cache-redis-failures.mjs', resolve(go), resolve(rust)]],
		['Shared Redis queue scripts', typescript, process.execPath, ['contracts/redis-queue-scripts.mjs', resolve(go), resolve(rust)]],
		['TypeScript Redis queue', resolve(typescript, 'packages/app'), process.execPath, [
			'--import', './scripts/test-environment.mjs', '../../node_modules/vitest/vitest.mjs', 'run', 'src/queue/tests/drivers/RedisQueueDriver.test.ts',
		]],
		['Go Redis queue', resolve(go, 'queue/redis'), 'go', ['test', '-mod=readonly', '-count=1', './...']],
		['Rust Redis queue and mixed-runtime handoff', resolve(rust), 'cargo', ['test', '--locked', '-p', 'db3-app', '--no-default-features', '--features', 'redis-queue', '--test', 'queue_redis']],
	);
	if (modes.has('--durable')) checks.push(
		['Notes cache outage and recovery in all editions', typescript, process.execPath, ['contracts/test-notes-cache-outage.mjs', resolve(go), resolve(rust)]],
		['Notes serialized previews in all editions', typescript, process.execPath, ['contracts/test-notes-serialized-preview.mjs', resolve(go), resolve(rust)]],
	);
}
if (modes.has('--durable') || modes.has('--cloud')) {
	checks.push(['Notes notifications, simulated mail providers and console replay', typescript, process.execPath, [
		'contracts/test-notes-notifications.mjs', resolve(go), resolve(rust), ...(modes.has('--cloud') ? ['--cloud'] : []),
	]]);
}
if (modes.has('--database-backup')) {
	checks.push(['Notes database backup and restore across editions', typescript, process.execPath, [
		'contracts/test-notes-database-backup.mjs', resolve(go), resolve(rust),
	]]);
}
if (modes.has('--cloud')) {
	checks.push(['Cloud native table design branch releases', typescript, process.execPath, [
		'contracts/test-cloud-native-table-design.mjs', resolve(env.DB3_CLOUD_CHECKOUT), resolve(go), resolve(rust),
	]]);
	checks.push(['Cloud field settings published by Notes', typescript, process.execPath, [
		'--import', 'tsx', 'contracts/test-notes-field-settings.mjs', resolve(env.DB3_CLOUD_CHECKOUT), resolve(go), resolve(rust),
	]]);
	checks.push(['Cloud-rendered Notes release roles', typescript, process.execPath, [
		'contracts/test-notes-release.mjs', resolve(env.DB3_CLOUD_CHECKOUT), resolve(go), resolve(rust),
	]]);
	checks.push(['Notes Studio development profiles', typescript, process.execPath, [
		'contracts/test-notes-studio.mjs', resolve(env.DB3_CLOUD_CHECKOUT), resolve(go), resolve(rust),
	]]);
}
if (modes.has('--images')) {
	for (const [name, edition, image, earlierImage] of [
		['Go', go, env.DB3_TEST_GO_IMAGE, env.DB3_TEST_GO_PREVIOUS_IMAGE],
		['Rust', rust, env.DB3_TEST_RUST_IMAGE, env.DB3_TEST_RUST_PREVIOUS_IMAGE],
	]) {
		checks.push([`${name} Docker image`, typescript, process.execPath, [
			'contracts/test-notes-image.mjs', resolve(env.DB3_CLOUD_CHECKOUT), resolve(edition), image, env.DB3_TEST_DOCKER_CONTEXT,
			...(earlierImage ? [earlierImage] : []),
		]]);
	}
}
if (modes.has('--mysql-vectors')) {
	checks.push(['Native vector storage on MySQL across editions', typescript, process.execPath, [
		'contracts/test-vector-storage.mjs', resolve(go), resolve(rust), '--mysql',
	]]);
}
let failed = false;
for (const [edition, cwd, command, args] of checks) {
	process.stdout.write(`\n${edition}\n`);
	const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
	if (result.error || result.status !== 0) {
		failed = true;
		process.stderr.write(`${edition} failed: ${result.error?.message ?? result.signal ?? result.status}\n`);
	}
}
if (failed) process.exitCode = 1;
