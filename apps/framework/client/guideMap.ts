/**
 * Stable page identities. Topics select complete authored examples from the edition guides.
 * The first item in each group is its starting point. API pages reuse the owning service.
 */
export const groups = [
	['Start here', 'welcome starter-app installation create-app project-structure app app-config apps config testing guide-workspace-notes guide-testing solve-a-problem package-app package-pure api-reference'],
	['AI', 'ai ai-agents ai-conversations ai-memory ai-views ai-images ai-embeddings ai-usage ai-providers'],
	['Authentication and security', 'auth security guide-auth cookbook-secrets'],
	['Handle requests', 'guide-api validation url ssr cookbook-streams'],
	['Handle data', 'active-record fields queries migrations cache storage media console guide-model-data guide-safe-migrations guide-files cookbook-transactions'],
	['Realtime', 'websocket events in-app notifications realtime-kanban realtime-presence realtime-actions realtime-jobs realtime-chat realtime-deployments realtime-yjs realtime-ai realtime-approvals realtime-uploads realtime-inventory realtime-permissions'],
	['Workflows', 'queue-overview scheduler flows mail billing guide-background cookbook-retries example-queue serialization'],
	['Cloud', 'logging dock dock-processes dock-servers'],
] as const;

/** Shared subjects use authored heading IDs rather than translated labels or brittle line numbers. */
const subjects: Record<string, string> = {
	welcome: 'getting-started',
	'starter-app': 'getting-started',
	installation: 'getting-started',
	'create-app': 'getting-started',
	'project-structure': 'read-application-configuration install-a-feature-app run-app-lifecycle-hooks',
	app: 'read-application-configuration run-app-lifecycle-hooks memoize-request-lookups run-combined-or-separate-roles drain-and-cancel-http-work',
	'app-config': 'read-application-configuration prepare-an-application-key',
	apps: 'install-a-feature-app install-a-packaged-feature-app open-a-packaged-feature-in-the-browser show-app-navigation-for-the-current-viewer inspect-the-app-catalogue run-app-lifecycle-hooks manage-a-feature-app-online',
	config: 'read-application-configuration',
	testing: 'check-application-readiness run-release-roles-locally',
	'guide-workspace-notes': 'getting-started',
	'guide-testing': 'check-application-readiness run-release-roles-locally',
	'solve-a-problem': 'handle-http-failures recover-from-a-database-outage inspect-failed-deliveries',
	'package-app': 'inspect-the-app-catalogue install-a-packaged-feature-app',
	'package-pure': 'serialize-durable-work resolve-a-local-scheduled-time',
	'api-reference': 'describe-an-app-api inspect-the-app-catalogue',
	ai: 'ai',
	'ai-agents': 'run-a-file-defined-agent extend-an-agent-in-code give-an-agent-a-scoped-app-route configure-coding-tools edit-workspace-files-with-an-agent build-a-defensive-security-review-agent use-agent-skills',
	'ai-conversations': 'track-direct-ai-conversations notes-ai-conversation',
	'ai-memory': 'search-saved-ai-conversations use-earlier-conversations-in-an-agent',
	'ai-views': 'write-and-open-a-versioned-workspace-file edit-workspace-files-with-an-agent',
	'ai-images': 'generate-embeddings-and-illustrations preview-private-images',
	'ai-embeddings': 'generate-embeddings-and-illustrations prepare-embedding-passages find-related-notes',
	'ai-usage': 'reserve-provider-budget spend-ai-credits',
	'ai-providers': 'add-your-own-ai-key configure-ai-provider-failover coordinate-provider-capacity',
	auth: 'extend-the-account-model issue-a-session-from-verified-authentication manage-sign-in-providers set-up-two-factor-sign-in register-and-use-a-passkey manage-signed-in-devices',
	security: 'prepare-an-application-key store-encrypted-model-settings store-private-password-fields limit-failed-password-sign-ins',
	'guide-auth': 'authentication-and-security',
	'cookbook-secrets': 'prepare-an-application-key store-encrypted-model-settings',
	'guide-api': 'describe-an-app-api validate-request-data handle-http-failures',
	validation: 'validate-request-data validate-record-updates',
	url: 'build-application-links import-a-linked-note',
	ssr: 'render-a-private-note render-a-public-guide load-assets-from-a-build-manifest develop-with-live-browser-assets',
	'cookbook-streams': 'stream-directly-to-a-workspace-disk upload-larger-notes-attachments',
	'active-record': 'configure-a-database-connection link-related-records page-and-filter-records patch-matching-records validate-record-updates',
	fields: 'store-flags-and-counts store-decimal-values declare-choice-fields store-uuid-text store-structured-json normalize-string-lists store-review-urls store-titles-and-long-text store-review-contact-emails generate-ulid-model-keys store-utc-timestamps store-private-password-fields',
	queries: 'page-and-filter-records project-joined-rows patch-matching-records monitor-database-queries',
	migrations: 'generate-migrations-from-models inspect-live-database-schema adopt-an-existing-schema reverse-an-authored-app-migration',
	cache: 'select-a-cache-store share-memory-cache-values derive-cache-lifetimes-from-values invalidate-a-cache-key use-portable-cache-keys use-a-shared-redis-cache',
	storage: 'attach-private-files use-s3-compatible-storage discover-storage-disks register-a-custom-storage-provider list-stored-files inspect-and-publish-local-files use-portable-storage-paths',
	media: 'browse-private-media-folders share-media-paths-with-file-versions write-a-revision-by-stable-item-id choose-managed-upload-types preview-private-images reconstruct-uploaded-images',
	console: 'browse-private-media-folders write-public-and-private-media',
	'guide-model-data': 'design-tables-from-files link-related-records page-and-filter-records',
	'guide-safe-migrations': 'back-up-an-application-database expand-a-schema-before-replacing-the-runtime reverse-an-authored-app-migration',
	'guide-files': 'attach-private-files choose-a-disk-for-notes-attachments upload-larger-notes-attachments',
	'cookbook-transactions': 'validate-record-updates publish-a-committed-application-event',
	websocket: 'watch-notes-changes connect-a-browser-client bound-websocket-resources connect-a-machine-client',
	events: 'publish-a-committed-application-event',
	'in-app': 'read-and-update-the-inbox deliver-while-a-notice-is-unread',
	notifications: 'read-and-update-the-inbox deliver-while-a-notice-is-unread send-a-web-push-notification send-an-intercom-notification',
	'realtime-kanban': 'watch-notes-changes collaborate-in-a-room',
	'realtime-presence': 'watch-local-session-presence',
	'realtime-actions': 'publish-a-committed-application-event read-and-update-the-inbox',
	'realtime-jobs': 'push-results-from-a-separate-worker',
	'realtime-chat': 'collaborate-in-a-room',
	'realtime-deployments': 'connect-a-machine-client push-results-from-a-separate-worker',
	'realtime-yjs': 'collaborate-in-a-room',
	'realtime-ai': 'notes-ai-conversation',
	'realtime-approvals': 'prepare-a-queued-agent-and-approve-its-output',
	'realtime-uploads': 'upload-larger-notes-attachments push-results-from-a-separate-worker',
	'realtime-inventory': 'watch-notes-changes',
	'realtime-permissions': 'watch-local-session-presence show-app-navigation-for-the-current-viewer',
	'queue-overview': 'generate-a-background-job run-a-redis-backed-queue dispatch-a-job-from-the-console configure-job-retries inspect-failed-deliveries chain-queue-jobs batch-queue-jobs configure-a-worker-pool run-combined-or-separate-roles',
	scheduler: 'schedule-a-queued-job resolve-a-local-scheduled-time operate-the-notes-schedule notes-scheduled-workflow',
	flows: 'edit-workflow-definition-files open-the-notes-workflow-designer inspect-and-replay-notes-workflow-runs run-an-agent-in-a-workflow',
	mail: 'configure-a-mail-transport send-transactional-mail',
	billing: 'preview-metered-usage collect-metered-invoices open-stripe-billing start-a-billing-plan check-billing-standing-and-spend receive-signed-invoice-events',
	'guide-background': 'generate-a-background-job configure-a-worker-pool run-combined-or-separate-roles',
	'cookbook-retries': 'configure-job-retries replay-a-failed-queue-job coordinate-provider-capacity',
	'example-queue': 'queue-a-notes-preview run-a-queue-worker-from-the-console',
	serialization: 'serialize-durable-work',
	logging: 'configure-application-logs check-application-readiness',
	dock: 'open-in-dock',
	'dock-processes': 'open-in-dock run-release-roles-locally',
	'dock-servers': 'open-in-dock inspect-reverse-proxy-routes',
};

/** Resolve a reference page to its service while retaining its own URL and return destination. */
export function guideSubjects(id: string): string[] {
	const key = id === 'queue-api' ? 'queue-overview' : id === 'guide-api' ? id : id.replace(/-api$/, '');
	return Object.hasOwn(subjects, key) ? subjects[key]!.split(' ') : [];
}

/** Flag related workflows whose TypeScript-specific implementation has no matching edition tutorial. */
export function isRelatedGuide(id: string): boolean {
	return id.endsWith('-api') && id !== 'guide-api' || id.startsWith('realtime-')
		|| ['console', 'package-pure', 'package-app', 'api-reference', 'testing', 'guide-testing', 'cookbook-transactions', 'dock-servers', 'dock-processes', 'solve-a-problem', 'ai-views', 'ai-memory', 'create-app'].includes(id);
}
