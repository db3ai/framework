import { App, type AppOptions } from '@db3.ai/app';
import { registerAgentTools } from '@db3.ai/app/ai';
import type { StarterConfig } from './config';
import { models } from './database/models';
import { authorizeNotesRead, authorizeNotesStop, notesAttentionTarget, registerQueuedNotesAgent } from './ai/noteConversations';
import { registerWorkspaceAgents } from './ai/workspaceFileAssistant';
import { WorkflowApplication } from './workflow/WorkflowApplication';
import { registerNotesDatabaseBackup } from './workflow/registerNotesDatabaseBackup';
import { registerWorkspaceSummary } from './workflow/registerWorkspaceSummary';
import { registerRecoveryWorker } from './auth/recoveryDelivery';
import { Note } from './models/Note';
import { workspaceAppId } from './http/noteWorkspaceApi';
import { NotesIdentity } from './models/NotesIdentity';
import { notificationType } from './http/notificationDemo';
import { notificationMail, prepareNotificationOutbox } from './notificationMail';
import { notesLogDestinations } from './notesLogDestinations';
import { noteProviderBudget } from './ai/noteProviderBudget';
import { noteAccountAllowance } from './ai/noteAccountAllowance';
import { noteWordCount } from './ai/noteWordCount';
import { openNotesArchive } from './files/openNotesArchive';

/** Creates the framework root. Test dependencies and temporary source roots enter at this boundary. */
export function createApplication(config: StarterConfig, options: Pick<AppOptions, 'db' | 'ai' | 'auth' | 'directory' | 'queue' | 'billing'> = {}) {
	const { googleClientId, googleClientIds, googleHostedDomain, googleJwksUrl } = config.auth;
	const providers = {
		password: config.passwordSuspension ? { driver: 'password' as const, suspension: config.passwordSuspension } : true as const,
		...(googleClientId ? { google: {
			clientIds: googleClientIds ?? [googleClientId], hostedDomain: googleHostedDomain, jwksUrl: googleJwksUrl,
		} } : {}),
	};
	const mail = notificationMail(config);
	const outputBudget = config.notesOutputBudget;
	const providerBudget = outputBudget === undefined
		? undefined
		: noteProviderBudget(() => application.db, outputBudget.limit, outputBudget.windowSeconds);
	const appOptions: AppOptions = {
		directory: new URL('../', import.meta.url),
		health: { service: config.name },
		dbOptions: { migrations: { models } },
		inApp: {
			/** Checks current access for note-scoped receipts, independently of the account inbox. */
			async authorizeScope(userId, scope) {
				return scope.type === 'account' || scope.type === 'note' && Boolean(await Note.where({ id: scope.id, owner: userId }).first());
			},
			/** Signals private membership only after the inbox confirms the mutation committed. */
			async onChanged(userId) {
				await application.webSockets.channels.publish(`inbox:${userId}`, { type: 'inbox.changed' });
			},
		},
		storage: {
			default: config.notesDisk ?? 'local',
			disks: { local: { driver: 'local', root: config.notesFiles ?? 'storage/app' } },
			drivers: { 'notes-archive': openNotesArchive },
		},
		...(mail ? { mail } : {}),
		log: notesLogDestinations(Boolean(config.notificationOutbox)),
		...(config.notesPush ? { push: config.notesPush } : {}),
		url: { baseUrl: config.origin },
		...(mail || config.notesPush || config.notesAgentAttention ? { notifications: {
			withoutContent: [notificationType, 'ai.conversation'],
			...(config.notesAgentAttention ? { types: {
				'ai.conversation': ['inApp', ...(mail ? ['mail' as const] : []), ...(config.notesPush ? ['push' as const] : [])],
			} } : {}),
		} } : {}),
		...(config.notesRealtime?.url ? { webSockets: {
			publish: { url: config.notesRealtime.url, token: config.notesRealtime.token },
		} } : {}),
		...options,
		ai: { ...config.ai, ...(providerBudget ? { providerBudget } : {}),
			...(config.notesAccountAllowance ? { allowance: noteAccountAllowance } : {}), ...(config.notesAssistantCredits ? { credits: {
			bucket: 'ai',
			maxPerRun: config.notesAssistantCredits.maxPerRun,
			/** Resolves the owner from the saved note rather than caller-supplied billing fields. */
			async wallet(scope: string) {
				const note = await Note.find(scope);
				return note?.owner ? { ownerId: note.owner, wallet: `note:${scope}` } : null;
			},
		} } : {}), ...options.ai, streaming: {
			...(config.notesAgentAttention ? { attention: { target: notesAttentionTarget } } : {}),
			...options.ai?.streaming, enabled: true, authorizeStop: options.ai?.streaming?.authorizeStop ?? authorizeNotesStop,
			authorize: options.ai?.streaming?.authorize ?? authorizeNotesRead,
		} },
		auth: {
			identityModel: NotesIdentity,
			...options.auth,
			providers: options.auth?.providers ? { ...providers, ...options.auth.providers } : undefined,
			allowProviderRegistration: email => email !== config.appsAdminEmail && (options.auth?.allowProviderRegistration?.(email) ?? true),
		},
		config: {
			auth: { providers, ...(config.notesPasskeys ? { passkeys: { name: 'db3 Notes', origin: config.origin } } : {}) },
			...(config.notesImageCache || process.env.DB3_NOTES_UPLOAD_DIRECTORY ? { media: {
				...(config.notesImageCache ? { images: config.notesImageCache } : {}),
				...(process.env.DB3_NOTES_UPLOAD_DIRECTORY ? { uploads: { directory: process.env.DB3_NOTES_UPLOAD_DIRECTORY } } : {}),
			} } : {}),
			notes: {
				...(config.notesAttachmentMaxBytes !== undefined ? { attachmentMaxBytes: config.notesAttachmentMaxBytes } : {}),
				...(config.notesAssistantCredits ? { assistantCredits: true } : {}),
				...(config.notesAccountAllowance ? { accountAllowance: true } : {}),
				...(config.notesDisk ? { filesDisk: config.notesDisk } : {}),
				...(config.notesAssistantProviders !== undefined ? { assistantProviders: config.notesAssistantProviders } : {}),
				...(config.notesAssistantSkills ? { assistantSkills: config.notesAssistantSkills } : {}),
				...(config.notesSummaryProviders !== undefined ? { summaryProviders: config.notesSummaryProviders } : {}),
				...(config.notesWebSearchMaxCalls !== undefined ? { webSearchMaxCalls: config.notesWebSearchMaxCalls } : {}),
				...(config.notesFileSearchStore ? { fileSearchStore: config.notesFileSearchStore } : {}),
				...(config.notesWorkspaceImageTool ? { workspaceImageTool: true, workspaceImageModel: config.notesImageModel } : {}),
				...(config.notesPastConversations ? { pastConversations: config.notesPastConversations } : {}),
			},
			...(config.appKey ? { security: { key: config.appKey } } : {}),
			...(config.notesCache ? { cache: config.notesCache } : {}),
		},
	};
	const application: App = config.notesWorkflowFile
		? new WorkflowApplication(appOptions, config.notesWorkflowFile)
		: new App(appOptions);
	if (config.notesImageCache?.cacheDisk) application.storage.disk(config.notesImageCache.cacheDisk);
	if (config.notesWorkspaceSummary) registerWorkspaceSummary(application);
	return application;
}

/**
 * Makes the bundled workspace routes visible in both catalogues before installation.
 * Loading the definition neither starts the service nor enables it for any workspace.
 */
export async function loadNotesCatalogue(application: App): Promise<void> {
	await application.apps.load(workspaceAppId);
}

/** Loads the installed apps and workflow declarations before any host takes jobs. */
export async function bootApplication(application: App, config: StarterConfig): Promise<void> {
	if (config.notesPush) void application.push.publicKey;
	await loadNotesCatalogue(application);
	await application.apps.boot();
	registerNotesDatabaseBackup(application);
	registerQueuedNotesAgent(application);
	registerWorkspaceAgents(application);
	registerAgentTools([noteWordCount]);
	if (config.recoveryOutbox || config.recoveryProvider) await registerRecoveryWorker(application, config);
	if (config.notificationOutbox) await prepareNotificationOutbox(config.notificationOutbox);
	if (application instanceof WorkflowApplication) await application.registerWorkflowSchedules();
}
