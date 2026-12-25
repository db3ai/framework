import 'dotenv/config';
import type { PushOptions } from '@db3.ai/app/push';
import type { PasswordSuspensionOptions } from '@db3.ai/app/auth';
import type { CacheOptions, CacheStoreOptions } from '@db3.ai/app/cache';
import { env } from '@db3.ai/app/config';
import type { BrowserCaptureOptions } from '@db3.ai/app/network/playwright';
import { builtInSkills, mergeSkills, type AgentSkill } from '@db3.ai/app/ai';
import { readNotesProviderSelection } from './ai/notesProvider';
import { readNoteOutputBudget } from './ai/noteProviderBudget';

/** Matches service hosts in the Cloud namespace assigned to a private environment. */
const privateCloudHost = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?\.db3-[0-7][0-9abcdefghjkmnpqrstvwxyz]{25}\.svc\.cluster\.local$/;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Enables passkeys with a kept key and a browser origin eligible for WebAuthn. */
function readPasskeys(origin: URL, appKey: string | undefined): { notesPasskeys?: true } {
	if (process.env.DB3_NOTES_PASSKEYS !== '1') return {};
	if (!appKey) throw new Error('Passkeys require a persistent APP_KEY.');
	if (origin.protocol !== 'https:' && !loopbackHosts.has(origin.hostname)) {
		throw new Error('Passkeys require an HTTPS or loopback APP_ORIGIN.');
	}
	return { notesPasskeys: true };
}

/** Builds server-only configuration. Only explicitly selected public values reach the UI. */
export function readConfig() {
	const production = process.env.NODE_ENV === 'production';
	const origin = process.env.APP_ORIGIN || 'http://localhost:5173';
	const parsedOrigin = new URL(origin);
	const host = process.env.HOST || '127.0.0.1';
	if (parsedOrigin.origin !== origin || !['http:', 'https:'].includes(parsedOrigin.protocol)) {
		throw new Error('APP_ORIGIN must be an exact HTTP or HTTPS origin.');
	}
	if (production && parsedOrigin.protocol === 'http:' && !(privateCloudHost.test(parsedOrigin.hostname) && Number(parsedOrigin.port) > 0)) {
		throw new Error('APP_ORIGIN in production requires HTTPS or a private db3 Cloud service origin.');
	}
	const appsManageOnline = process.env.APPS_MANAGE_ONLINE === 'true';
	const appsAdminUserId = process.env.APP_ADMIN_USER_ID?.trim() || undefined;
	if (appsAdminUserId && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(appsAdminUserId)) throw new Error('APP_ADMIN_USER_ID must be a user ULID.');
	if (appsManageOnline && !appsAdminUserId) throw new Error('Online app management requires APP_ADMIN_USER_ID.');
	const notesWorkflowFile = process.env.DB3_NOTES_WORKFLOW_WEBHOOKS === '1' ? process.env.DB3_NOTES_FLOW_FILE?.trim() : undefined;
	if (process.env.DB3_NOTES_WORKFLOW_WEBHOOKS === '1' && !notesWorkflowFile) throw new Error('Durable workflow triggers require DB3_NOTES_FLOW_FILE.');
	const notesCache = readNotesCache();
	const notesQueue = readNotesQueue();
	const notesSummaryProviders = readNotesProviderSelection('DB3_NOTES_SUMMARY_PROVIDERS');
	const notesAssistantProviders = readNotesProviderSelection('DB3_NOTES_ASSISTANT_PROVIDERS');
	const notesAssistantSkills = readNotesAssistantSkills();
	const webSearch = process.env.DB3_NOTES_WEB_SEARCH_MAX_CALLS?.trim() || '';
	if (webSearch && !/^[1-8]$/.test(webSearch)) throw new Error('DB3_NOTES_WEB_SEARCH_MAX_CALLS must be between 1 and 8.');
	const fileSearch = process.env.DB3_NOTES_FILE_SEARCH_STORE?.trim();
	if (fileSearch && !/^vs_[A-Za-z0-9_-]{1,197}$/u.test(fileSearch)) {
		throw new Error('DB3_NOTES_FILE_SEARCH_STORE must identify an OpenAI vector store.');
	}
	const pastConversations = process.env.DB3_NOTES_PAST_CONVERSATIONS?.trim() || '0';
	if (!/^\d+$/.test(pastConversations) || Number(pastConversations) > 50) throw new Error('DB3_NOTES_PAST_CONVERSATIONS must be between 0 and 50.');
	const notesOutputBudget = readNoteOutputBudget();
	const notesAssistantCredits = process.env.DB3_NOTES_AI_CREDITS === '1';
	const assistantCreditLimit = process.env.DB3_NOTES_AI_MAX_CREDITS_PER_RUN?.trim() || '0';
	if (notesAssistantCredits && (!/^\d+$/.test(assistantCreditLimit) || Number(assistantCreditLimit) > 0xffffffff)) {
		throw new Error('DB3_NOTES_AI_MAX_CREDITS_PER_RUN must be an unsigned integer.');
	}
	const compactAfter = process.env.DB3_NOTES_COMPACT_AFTER_TOKENS?.trim() || '0';
	if (!/^\d+$/.test(compactAfter) || Number(compactAfter) > 0xffffffff) throw new Error('DB3_NOTES_COMPACT_AFTER_TOKENS must be an unsigned integer.');
	const compactAfterTokens = Number(compactAfter);
	const contextWindow = process.env.DB3_NOTES_CONTEXT_WINDOW_TOKENS?.trim() || '0';
	if (!/^\d+$/.test(contextWindow) || Number(contextWindow) > 0xffffffff) throw new Error('DB3_NOTES_CONTEXT_WINDOW_TOKENS must be an unsigned integer.');
	const contextWindowTokens = Number(contextWindow);
	const notesMachineGrantFile = process.env.DB3_NOTES_MACHINE_GRANT_FILE?.trim();
	const relayToken = process.env.DB3_NOTES_REALTIME_TOKEN?.trim() || '';
	const relayUrl = process.env.DB3_NOTES_REALTIME_URL?.trim() || undefined;
	const appKey = process.env.APP_KEY?.trim() || undefined;
	const inactivityTimeout = readProviderInactivityTimeout();
	if ((relayToken || relayUrl) && !/^[A-Za-z0-9_-]{32,256}$/.test(relayToken)) {
		throw new Error('The Notes realtime relay requires a 32 to 256 character URL-safe service token.');
	}
	return {
		name: process.env.APP_NAME || 'My DB3 app',
		...readNotesCapture(),
		origin,
		production,
		...(process.env.DB3_NOTES_RENEW_SESSION_ON_PASSWORD_CHANGE === '1' ? { renewSessionOnPasswordChange: true } : {}),
		appsAdminEmail: process.env.APP_ADMIN_EMAIL?.trim().toLowerCase() || undefined,
		appsAdminUserId,
		appsManageOnline,
		trustedProxies: process.env.TRUSTED_PROXIES?.split(',').map(value => value.trim()).filter(Boolean) || [],
		notesWorkflowFile,
		...(process.env.DB3_NOTES_STRIPE_WEBHOOK_SECRET ? { notesStripeWebhook: {
			secret: process.env.DB3_NOTES_STRIPE_WEBHOOK_SECRET,
			...(process.env.DB3_NOTES_STRIPE_API_KEY ? { apiKey: process.env.DB3_NOTES_STRIPE_API_KEY } : {}),
			...(process.env.DB3_NOTES_STRIPE_API_ORIGIN ? { apiOrigin: process.env.DB3_NOTES_STRIPE_API_ORIGIN } : {}),
		} } : {}),
		...(process.env.DB3_NOTES_WORKSPACE_SUMMARY === '1' ? { notesWorkspaceSummary: true } : {}),
		recoveryOutbox: process.env.DB3_NOTES_RECOVERY_OUTBOX?.trim() || undefined,
		recoveryProvider: process.env.DB3_NOTES_RECOVERY_PROVIDER?.trim() || undefined,
		notificationOutbox: process.env.DB3_NOTES_NOTIFICATION_OUTBOX?.trim() || undefined,
		notificationProvider: process.env.DB3_NOTES_NOTIFICATION_PROVIDER?.trim() || undefined,
		...(process.env.DB3_NOTES_AGENT_ATTENTION === '1' ? { notesAgentAttention: true } : {}),
		...readNotesPush(origin, appKey),
		...readPasskeys(parsedOrigin, appKey),
		notesFiles: process.env.DB3_NOTES_FILES?.trim() || undefined,
		notesDisk: process.env.DB3_NOTES_DISK?.trim() || undefined,
		...readNotesImageCache(),
		...readNotesGenerationModels(),
		...(process.env.DB3_NOTES_WORKSPACE_IMAGE_TOOL === '1' ? { notesWorkspaceImageTool: true } : {}),
		...(notesSummaryProviders !== undefined ? { notesSummaryProviders } : {}),
		...(notesAssistantProviders !== undefined ? { notesAssistantProviders } : {}),
		...(notesAssistantSkills ? { notesAssistantSkills } : {}),
		...(webSearch ? { notesWebSearchMaxCalls: Number(webSearch) } : {}),
		...(fileSearch ? { notesFileSearchStore: fileSearch } : {}),
		...(Number(pastConversations) ? { notesPastConversations: Number(pastConversations) } : {}),
		...(notesOutputBudget !== undefined ? { notesOutputBudget } : {}),
		...(notesAssistantCredits ? { notesAssistantCredits: { maxPerRun: Number(assistantCreditLimit) } } : {}),
		...(process.env.DB3_NOTES_AI_ACCOUNT_ALLOWANCE === '1' ? { notesAccountAllowance: true } : {}),
		...readNotesAttachmentLimit(),
		...readNotesImportOrigin(),
		...(notesCache ? { notesCache } : {}),
		...(notesQueue ? { notesQueue } : {}),
		...(compactAfterTokens ? { compactAfterTokens } : {}),
		...(contextWindowTokens ? { contextWindowTokens } : {}),
		...(notesMachineGrantFile ? { notesMachineGrantFile } : {}),
		...(relayToken ? { notesRealtime: { token: relayToken, url: relayUrl } } : {}),
		appKey,
		port: Number(process.env.PORT || 3001),
		host,
		...readPasswordSuspension(),
		auth: readGoogleAuth(parsedOrigin, host, production),
		ai: {
			apiKey: process.env.OPENAI_API_KEY?.trim() || '',
			model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
			...(inactivityTimeout === undefined ? {} : { timeoutMs: inactivityTimeout }),
		},
	};
}

/** Reads the host's provider wait limit independently of the Notes spending deadline. */
function readProviderInactivityTimeout(): number | undefined {
	const raw = process.env.DB3_NOTES_AI_INACTIVITY_TIMEOUT_MS?.trim();
	if (!raw) return undefined;
	const limit = Number(raw);
	if (!/^\d+$/.test(raw) || limit < 1 || limit > 2_147_483_647) {
		throw new Error('DB3_NOTES_AI_INACTIVITY_TIMEOUT_MS must be a positive millisecond integer');
	}
	return limit;
}

/** Selects built-in guides from trusted host configuration before the web or queue role starts. */
function readNotesAssistantSkills(): AgentSkill[] | undefined {
	const setting = process.env.DB3_NOTES_ASSISTANT_SKILLS?.trim();
	if (!setting) return undefined;
	const available = new Map(builtInSkills().map(skill => [skill.name, skill]));
	return mergeSkills(setting.split(',').map(value => {
		const skill = available.get(value.trim());
		if (!skill) throw new Error('DB3_NOTES_ASSISTANT_SKILLS requires known built-in skill names.');
		return skill;
	}));
}

/** Reads optional Notes password-policy settings while keeping the framework defaults when omitted. */
function readPasswordSuspension(): { passwordSuspension?: PasswordSuspensionOptions } {
	const maxFailedAttempts = suspensionInteger('AUTH_PASSWORD_SUSPENSION_MAX_ATTEMPTS', 1, 1_000_000);
	const durationMs = suspensionInteger('AUTH_PASSWORD_SUSPENSION_DURATION_MS', 1_000, 86_400_000);
	if (maxFailedAttempts === undefined && durationMs === undefined) return {};
	return { passwordSuspension: { maxFailedAttempts, durationMs } };
}

/** Parses an integer override and rejects invalid policy at app startup. */
function suspensionInteger(name: string, minimum: number, maximum: number): number | undefined {
	const value = process.env[name]?.trim();
	if (!value) return undefined;
	const number = Number(value);
	if (!/^[0-9]+$/.test(value) || number < minimum || number > maximum) {
		throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
	}
	return number;
}

/** Selects explicit models for the optional direct Notes AI operations. */
function readNotesGenerationModels(): { notesEmbeddingModel?: string; notesImageModel?: string } {
	return {
		notesEmbeddingModel: process.env.DB3_NOTES_EMBEDDING_MODEL?.trim() || undefined,
		notesImageModel: process.env.DB3_NOTES_IMAGE_MODEL?.trim() || undefined,
	};
}

/** Accepts a positive app-owned byte limit with a bounded maximum for the reference app. */
function readNotesAttachmentLimit(): { notesAttachmentMaxBytes?: number } {
	const value = env.string('DB3_NOTES_ATTACHMENT_MAX_BYTES')?.trim();
	if (!value) return {};
	const size = Number(value);
	if (!/^[0-9]+$/.test(value) || size < 1 || size > 64 * 1024 * 1024) {
		throw new Error('DB3_NOTES_ATTACHMENT_MAX_BYTES must be an integer from 1 to 67108864.');
	}
	return { notesAttachmentMaxBytes: size };
}

/** Enables browser push with a stable app key and optional provider policy. */
function readNotesPush(origin: string, appKey?: string): { notesPush?: PushOptions } {
	if (process.env.DB3_NOTES_WEB_PUSH !== '1') return {};
	if (!appKey) throw new Error('Notes Web Push requires APP_KEY.');
	const hosts = process.env.DB3_NOTES_PUSH_HOSTS?.split(',').map(host => host.trim()).filter(Boolean);
	return { notesPush: { subject: process.env.DB3_NOTES_PUSH_SUBJECT?.trim() || origin, ...(hosts?.length ? { hosts } : {}) } };
}

/** Limits the optional imported source to a trusted exact HTTP(S) origin. */
function readNotesImportOrigin(): { notesImportOrigin?: string } {
	const value = process.env.DB3_NOTES_IMPORT_ORIGIN?.trim();
	if (!value) return {};
	const origin = URL.canParse(value) ? new URL(value) : undefined;
	if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/') {
		throw new Error('DB3_NOTES_IMPORT_ORIGIN must be one exact HTTP(S) origin.');
	}
	return { notesImportOrigin: origin.origin };
}

/** Reads the private capture worker separately from public app configuration. */
function readNotesCapture(): { notesCapture?: BrowserCaptureOptions } {
	const workerOrigin = process.env.DB3_NOTES_CAPTURE_WORKER?.trim();
	if (!workerOrigin) return {};
	const allowedOrigin = process.env.DB3_NOTES_CAPTURE_ORIGIN?.trim();
	return { notesCapture: { workerOrigin, token: process.env.DB3_NOTES_CAPTURE_TOKEN ?? '', allowedOrigin } };
}

/** Configures trusted Google audiences and restricts custom keys to the local Notes fixture. */
function readGoogleAuth(origin: URL, host: string, production: boolean) {
	const clientIds = [...new Set([
		process.env.GOOGLE_AUTH_CLIENT_ID ?? '', ...(process.env.GOOGLE_AUTH_CLIENT_IDS ?? '').split(','),
	].map(value => value.trim()).filter(Boolean))];
	const hostedDomain = process.env.GOOGLE_AUTH_HOSTED_DOMAIN?.trim();
	const jwksUrl = process.env.DB3_NOTES_GOOGLE_JWKS_URL?.trim();
	if (jwksUrl) {
		const endpoint = URL.canParse(jwksUrl) ? new URL(jwksUrl) : undefined;
		if (!clientIds.length || production || !loopbackHosts.has(origin.hostname) || !loopbackHosts.has(host) || !endpoint ||
			!['http:', 'https:'].includes(endpoint.protocol) || !loopbackHosts.has(endpoint.hostname) ||
			endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
			throw new Error('The Notes Google key fixture requires configured clients and loopback app and provider addresses.');
		}
	}
	return {
		googleClientId: clientIds[0] ?? '',
		...(clientIds.length > 1 ? { googleClientIds: clientIds } : {}),
		...(hostedDomain ? { googleHostedDomain: hostedDomain } : {}),
		...(jwksUrl ? { googleJwksUrl: jwksUrl } : {}),
	};
}

/** Resolves the optional independent queue and its producer or worker role. */
function readNotesQueue(): { url: string; prefix: string; workers: number } | undefined {
	const url = process.env.DB3_NOTES_QUEUE_URL?.trim() ?? '';
	const prefix = process.env.DB3_NOTES_QUEUE_PREFIX?.trim() ?? '';
	if (!url && !prefix) return undefined;
	if (!URL.canParse(url) || !/^[a-zA-Z0-9_-]{1,200}$/.test(prefix)) {
		throw new Error('The Notes queue requires a Redis URL and an application prefix.');
	}
	const endpoint = new URL(url);
	if (!['redis:', 'rediss:'].includes(endpoint.protocol) || !endpoint.hostname || endpoint.search || endpoint.hash) {
		throw new Error('The Notes queue requires a Redis connection URL.');
	}
	const count = process.env.DB3_NOTES_QUEUE_WORKERS?.trim() || '2';
	const workers = Number(count);
	if (!/^\d+$/.test(count) || workers > 64) throw new Error('DB3_NOTES_QUEUE_WORKERS must be an integer from 0 to 64.');
	return { url, prefix, workers };
}

/** Selects the Notes cache store while leaving other providers unopened. */
function readNotesCache(): CacheOptions | undefined {
	const url = process.env.DB3_NOTES_CACHE_URL?.trim() ?? '';
	const namespace = process.env.DB3_NOTES_CACHE_NAMESPACE?.trim() ?? '';
	const selected = process.env.DB3_NOTES_CACHE_STORE?.trim();
	const clone = process.env.DB3_NOTES_CACHE_CLONE?.trim();
	if (!selected && !url && !namespace && !clone) return undefined;
	const store = selected || (url || namespace ? 'shared' : 'memory');
	if (store !== 'memory' && store !== 'shared') {
		throw new Error('DB3_NOTES_CACHE_STORE must be memory or shared.');
	}
	const stores: Record<string, CacheStoreOptions> = { memory: { driver: 'memory', ttl: 30_000 } };
	if (store === 'memory') {
		if (clone && clone !== 'true' && clone !== 'false') {
			throw new Error('DB3_NOTES_CACHE_CLONE must be true or false.');
		}
		if (clone === 'false') stores.memory = { driver: 'memory', ttl: 30_000, clone: false };
		return { default: store, stores };
	}

	if (!url || !/^[a-zA-Z0-9_-]{1,200}$/.test(namespace)) {
		throw new Error('The Notes cache requires a URL and a namespace of 1 to 200 letters, digits, underscores or hyphens.');
	}
	if (!URL.canParse(url)) throw new Error('The Notes cache requires a Redis connection URL.');
	const endpoint = new URL(url);
	if (!['redis:', 'rediss:'].includes(endpoint.protocol) || !endpoint.hostname || endpoint.search || endpoint.hash) {
		throw new Error('The Notes cache requires a Redis connection URL.');
	}
	const failure = process.env.DB3_NOTES_CACHE_FAILURE?.trim();
	if (failure && failure !== 'bypass' && failure !== 'strict') {
		throw new Error('DB3_NOTES_CACHE_FAILURE must be bypass or strict.');
	}
	const policy = failure ? { throwOnConnectError: failure === 'strict', throwOnErrors: failure === 'strict' } : {};
	stores.shared = { driver: 'redis', url, namespace, ttl: 30_000, connectionTimeoutMs: 2_000, ...policy };
	return { default: store, stores };
}

/** Complete server configuration, injectable in tests without reading a real AI key. */
export type StarterConfig = Omit<ReturnType<typeof readConfig>, 'appsAdminEmail' | 'appsAdminUserId' | 'appsManageOnline' | 'trustedProxies' | 'notesWorkflowFile' | 'recoveryOutbox' | 'recoveryProvider' | 'notificationOutbox' | 'notificationProvider' | 'notesFiles' | 'notesDisk' | 'appKey'> & { appsAdminEmail?: string; appsAdminUserId?: string; appsManageOnline?: boolean; trustedProxies?: string[]; notesWorkflowFile?: string; recoveryOutbox?: string; recoveryProvider?: string; notificationOutbox?: string; notificationProvider?: string; notesFiles?: string; notesDisk?: string; appKey?: string };

/** Reads the optional disposable image storage independently of the upload disk. */
function readNotesImageCache(): { notesImageCache?: { cacheDisk?: string; cachePrefix?: string } } {
	const cacheDisk = process.env.DB3_NOTES_IMAGE_CACHE_DISK?.trim();
	const cachePrefix = process.env.DB3_NOTES_IMAGE_CACHE_PREFIX?.trim();
	if (!cacheDisk && !cachePrefix) return {};
	return { notesImageCache: { ...(cacheDisk ? { cacheDisk } : {}), ...(cachePrefix ? { cachePrefix } : {}) } };
}
