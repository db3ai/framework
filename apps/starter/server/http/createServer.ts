import Fastify, { type FastifyBaseLogger, type FastifyReply, type FastifyRequest } from 'fastify';
import { registerHttpExchangeMonitor } from '@db3.ai/app/logging';
import { registerBrowserJsonFormatting, registerHttpErrorHandler } from '@db3.ai/app/server';
import { InAppError } from '@db3.ai/app/in-app';
import { databaseHealthCheck } from '@db3.ai/app/health';
import { withQueryMonitorCategory } from '@db3.ai/app/db';
import { validate } from '@db3.ai/app/validation';
import { registerHealthRoute } from '@db3.ai/app/health/fastify';
import { registerInAppRoutes } from './inApp';
import { registerNotificationDemo } from './notificationDemo';
import { pushDevicePath, registerWebPushDevices } from './webPushDevices';
import { registerCollaboration } from '../collaboration/registerCollaboration';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { App } from '@db3.ai/app';
import { AppRouteError } from '@db3.ai/app/apps';
import type { SubAppAction } from '@db3.ai/app/apps/contracts';
import { registerAppRoutes } from '@db3.ai/app/apps/fastify';
import { FLOW_TRIGGER_PREFIX, registerFlowTriggerRoutes } from '@db3.ai/app/flows/fastify';
import { AuthIdentityExistsError, PasswordSuspendedError, UserIdentity } from '@db3.ai/app/auth';
import { AIRequestError, AIRateLimitDeferredError, AIConfigurationError, AIUsagePersistenceError, AIProviderBudgetDeniedError, AIAllowanceExceededError } from '@db3.ai/app/ai';
import type { StarterConfig } from '../config';
import { bootApplication } from '../app';
import { Note } from '../models/Note';
import { NoteOverview } from '../models/NoteOverview';
import { forgetNoteStats, noteStats } from '../models/noteStats';
import { AiAllowance } from '../ai/AiAllowance';
import { noteSummaryHistory, noteSummaryList, summariseNote } from '../ai/summariseNote';
import { hasNotesProvider } from '../ai/notesProvider';
import { registerNoteConversations } from '../ai/noteConversations';
import { registerNoteGeneration } from './noteGeneration';
import { invoiceWebhookPath, registerInvoiceWebhook } from '../billing/invoiceWebhook';
import { registerPasswordRecovery } from './passwordRecovery';
import { registerProviderRoutes } from './authProviders';
import { registerAccountMerge } from './accountMerge';
import { registerAccountPreferences } from './accountPreferences';
import { registerTwoFactorRoutes, factorSignInError } from './twoFactor';
import { passkeySettingsPath, passkeySignInPath, registerPasskeyRoutes } from './passkeyRoutes';
import { notesPublishPath, publishNoteChange, registerNoteEvents } from './noteRealtime';
import { hasErrorCode, registerNoteAttachments } from './noteAttachments';
import { browserSessionOptions, requireUser, sessionCookie, sessionCookieOptions, sessionUser, setSession } from './session';
import { registerSessionRoutes } from './sessionRoutes';
import { HttpError } from './errors';
import { registerNoteListing } from './noteListing';
import { registerNotePreviews } from './notePreviews';
import { createOwnedNote } from './createOwnedNote';
import { registerNoteImport } from './noteImport';
import { registerNotePage } from './registerNotePage';
import { registerNotesGuide } from './registerNotesGuide';
import { registerNoteWorkspaces } from './noteWorkspaces';
import { registerWorkspaceIntegration } from './registerWorkspaceIntegration';
import { privateWorkspaceRoute, registerWorkspaceRouteReference, workspaceMcpPath } from './noteWorkspaceApi';
import { registerWorkspaceFiles } from './workspaceFiles';
import { registerWorkspaceAssistants } from '../ai/workspaceFileAssistant';
import { WorkflowApplication } from '../workflow/WorkflowApplication';
import { flowDesignerApiPrefix, registerWorkflowDesigner } from '../workflow/registerWorkflowDesigner';

const email = { type: 'string', format: 'email', maxLength: 255 };
const password = { type: 'string', minLength: 12, maxLength: 128 };
const credentials = { type: 'object', additionalProperties: false, required: ['email', 'password'], properties: { email, password } };
const noteBody = { type: 'object', additionalProperties: false, required: ['title', 'body'], properties: { title: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' }, body: { type: 'string', minLength: 1, maxLength: 20_000, pattern: '\\S' } } };
const noteParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } } };
const notePatch = { ...noteBody, required: [], minProperties: 1 };
const noteWriteRules = Note.validationRules();
const APP_MANAGEMENT_SESSION_AGE_MS = 15 * 60 * 1000;

/** Checks raw Notes input before Fastify applies its JSON schema coercion. */
async function validateNoteWrite(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
	const body = request.body;
	const fields = body && typeof body === 'object' && !Array.isArray(body) ? Object.entries(body) : [];
	if (fields.length > 0 && fields.every(([field, value]) => (
		Object.hasOwn(noteWriteRules, field) && typeof value === 'string' && value.trim().length > 0
	))) {
		const rules = request.method === 'PATCH'
			? Object.fromEntries(fields.map(([field]) => [field, noteWriteRules[field]]))
			: noteWriteRules;
		if (validate(body, rules).valid) return;
	}
	return reply.code(400).send({ message: 'Check the supplied fields and their length limits.' });
}

/** Maps deliberate Notes and framework errors whose public messages belong to the app. */
function noteHttpFailure(error: unknown): { statusCode: number; body: { message: string; error?: string; code?: string } } | undefined {
	if (error instanceof PasswordSuspendedError) return { statusCode: 429, body: { error: 'too_many_attempts', message: error.message } };
	if (error instanceof InAppError) return { statusCode: { invalid: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409 }[error.code], body: { message: error.message } };
	if (error instanceof HttpError || error instanceof AppRouteError) return { statusCode: error.statusCode, body: { message: error.message } };
	if (error instanceof AuthIdentityExistsError) return { statusCode: 409, body: { message: 'An account with that email already exists. Try signing in.' } };
	if (error instanceof AIProviderBudgetDeniedError) return { statusCode: 429, body: { message: error.message, code: error.code } };
	if (error instanceof AIAllowanceExceededError) return { statusCode: 429, body: { message: error.message, code: error.publicCode } };
	if (error instanceof AIRequestError || error instanceof AIRateLimitDeferredError || error instanceof AIConfigurationError || error instanceof AIUsagePersistenceError) {
		const deferred = error instanceof AIRateLimitDeferredError;
		return { statusCode: deferred ? 429 : 502, body: { message: 'AI could not complete this request. Check the server API key, model and provider limits before trying again.', code: deferred ? 'rate_limit' : 'ai_failed' } };
	}
	return undefined;
}

/**
 * Grants lifecycle authority only to the provisioned, verified account on a recent session.
 * @param application - Request-scoped authentication owner.
 * @param config - Server-only administrator policy.
 * @param user - Authenticated identity from the current session.
 * @returns Whether the current request can manage installed apps.
 */
function isNotesAdministrator(application: App, config: StarterConfig, user: UserIdentity): boolean {
	const createdAt = application.auth.token?.createdAt?.getTime();
	const age = createdAt === undefined ? Infinity : Date.now() - createdAt;
	return Boolean(config.appsAdminUserId
		&& user.id === config.appsAdminUserId
		&& user.emailVerifiedAt
		&& (!config.appsAdminEmail || user.email?.toLowerCase() === config.appsAdminEmail)
		&& age >= 0
		&& age <= APP_MANAGEMENT_SESSION_AGE_MS);
}

/** Holds the owned note row through a mutation so it cannot race an ownership change. */
function mutateOwnedNote(application: App, owner: string, id: string, change: (note: Note) => Promise<unknown>): Promise<Note> {
	return application.db.transaction(async () => {
		const note = await Note.where({ id, owner }).forUpdate().first();
		if (!note) throw new HttpError(404, 'Note not found.');
		await change(note);
		return note;
	});
}

/**
 * Composes real Auth/ActiveRecord routes and the optional server-only AI client.
 * External HTTP may be replaced in tests; framework services are never mocked.
 */
export async function createServer(application: App, config: StarterConfig) {
	if (config.appsManageOnline) {
		if (!config.appsAdminUserId) throw new Error('Online app management requires APP_ADMIN_USER_ID.');
		const administrator = await UserIdentity.find(config.appsAdminUserId);
		if (!administrator?.emailVerifiedAt || (config.appsAdminEmail && administrator.email?.toLowerCase() !== config.appsAdminEmail)) {
			throw new Error('Online app management requires a provisioned, verified administrator.');
		}
	}
	await bootApplication(application, config);
	const server = Fastify({ loggerInstance: application.log.logger as FastifyBaseLogger, bodyLimit: 96 * 1024, trustProxy: config.trustedProxies?.length ? config.trustedProxies : false, ajv: { customOptions: { removeAdditional: false } } });
	const protectedErrors = process.env.DB3_NOTES_HTTP_ERROR_BOUNDARY === '1';
	if (protectedErrors) {
		registerHttpErrorHandler(server, {
			/** Preserves deliberate app statuses while leaving unrecognized exceptions private. */
			mapError(error) {
				const known = noteHttpFailure(error);
				if (!known) return undefined;
				return { statusCode: known.statusCode, body: { ...known.body, error: known.body.error ?? 'request_error' } };
			},
		});
	} else {
		registerBrowserJsonFormatting(server);
	}
	// Masked request bodies are logged in production too, for the request list in db3 Cloud.
	registerHttpExchangeMonitor(server, {
		requestBodies: true,
		logHiddenRequestBodies: process.env.NODE_ENV?.trim().toLowerCase() === 'production',
		exclude: request => request.routeOptions.url?.startsWith('/api/account/two-factor/') === true
			|| request.routeOptions.url?.startsWith('/api/account/merge') === true
			|| request.routeOptions.url?.startsWith(passkeySettingsPath) === true
			|| request.routeOptions.url?.startsWith(passkeySignInPath) === true
			|| request.routeOptions.url === pushDevicePath
			|| request.routeOptions.url === invoiceWebhookPath
			|| request.routeOptions.url?.startsWith('/api/notes/:id/attachments') === true
			|| request.routeOptions.url?.startsWith('/api/note-workspaces/:organization/files') === true
			|| request.routeOptions.url?.startsWith(flowDesignerApiPrefix) === true
			|| privateWorkspaceRoute(request.url),
	});
	const ai = hasNotesProvider(application.ai) ? application.ai : null;
	const summaryAI = config.notesSummaryProviders === undefined ? ai : application.ai;
	const assistantAI = config.notesAssistantProviders === undefined ? ai : application.ai;
	const allowance = new AiAllowance();
	application.health.register('database', databaseHealthCheck(application.db));
	registerHealthRoute(server, { app: application });
	await server.register(cookie);
	await server.register(rateLimit, {
		max: 120,
		timeWindow: '1 minute',
		cache: 10_000,
		/** Keeps worker publications and browser traffic in separate source quotas. */
		keyGenerator: request => request.routeOptions.url === notesPublishPath ? `publish:${request.ip}` : request.ip,
	});
	server.addHook('onRequest', (request, reply, done) => {
		const hostedForm = config.notesWorkflowFile && request.routeOptions.url === `${FLOW_TRIGGER_PREFIX}/:flow/:trigger/form`;
		reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin');
		if (!hostedForm) reply.header('X-Frame-Options', 'DENY');
		// Strict Origin verification covers login CSRF as well as authenticated writes.
		const webhook = config.notesWorkflowFile && request.routeOptions.url === `${FLOW_TRIGGER_PREFIX}/:flow/:trigger`;
		const invoiceWebhook = config.notesStripeWebhook && request.routeOptions.url === invoiceWebhookPath;
		const workerPublish = config.notesRealtime && request.routeOptions.url === notesPublishPath;
		const workspaceToolCall = request.routeOptions.url === workspaceMcpPath;
		if (!webhook && !invoiceWebhook && !hostedForm && !workerPublish && !workspaceToolCall && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.headers.origin !== config.origin) {
			reply.code(403).send({ message: 'Request origin is not allowed.' });
			return;
		}
		if (request.method === 'PUT' && privateWorkspaceRoute(request.url)
			&& request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
			reply.code(400).send({ message: 'Send JSON.' });
			return;
		}
		if (request.routeOptions.url === '/api/notes' || request.routeOptions.url?.startsWith('/api/notes/')) {
			application.requestContext.run(() => withQueryMonitorCategory('notes', done));
		} else {
			application.requestContext.run(done);
		}
	});
	if (config.notesWorkflowFile) await registerFlowTriggerRoutes(server, () => application.flows.triggers);
	if (application instanceof WorkflowApplication && application.editableWorkflowDirectory && config.appsAdminUserId) {
		await registerWorkflowDesigner(server, application, async request => {
			const user = await requireUser(application, request);
			if (!isNotesAdministrator(application, config, user)) throw new HttpError(403, 'Workflow editing requires the configured administrator and a recent sign-in.');
		});
	}
	if (config.notesStripeWebhook) await registerInvoiceWebhook(server, application, config.notesStripeWebhook);
	if (!protectedErrors) server.setErrorHandler((error, _request, reply) => {
		const known = noteHttpFailure(error);
		if (known) return reply.code(known.statusCode).send(known.body);
		if (error && typeof error === 'object' && 'validation' in error) return reply.code(400).send({ message: 'Check the supplied fields and their length limits.' });
		if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 400) return reply.code(400).send({ message: 'Invalid request.' });
		if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 413) return reply.code(413).send({ message: 'Payload too large.' });
		if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 429) return reply.code(429).send({ message: 'Too many requests. Try again shortly.' });
		// Do not serialize SQL errors, request bodies, credentials or provider payloads.
		return reply.code(500).send({ message: 'The request could not be completed.' });
	});
	const passwordRecoveryEnabled = Boolean(config.recoveryOutbox || config.recoveryProvider);
	server.get('/api/config', async () => ({
		name: config.name, aiEnabled: Boolean(ai), googleClientId: config.auth.googleClientId,
		...(application.auth.passkeys.enabled ? { passkeyEnabled: true } : {}),
		passwordRecoveryEnabled, accountMergeEnabled: Boolean(config.appKey),
		...(config.notesPush ? { webPushEnabled: true } : {}),
	}));
	registerPasswordRecovery(server, application, passwordRecoveryEnabled, config.recoveryProvider);
	registerProviderRoutes(server, application, config.origin, config.renewSessionOnPasswordChange);
	registerAccountMerge(server, application, config.origin, Boolean(config.auth.googleClientId));
	registerAccountPreferences(server, application);
	registerTwoFactorRoutes(server, application, config.origin);
	registerPasskeyRoutes(server, application, config.origin);
	registerSessionRoutes(server, application, config.origin);
	server.get('/api/me', async request => {
		const user = await sessionUser(application, request);
		return { user: user ? { id: user.id, name: user.name, email: user.email } : null };
	});
	server.post<{ Body: { name: string; email: string; password: string } }>('/api/register', {
		config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
		schema: { body: { ...credentials, required: ['name', 'email', 'password'], properties: { ...credentials.properties, name: { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' } } } },
	}, async (request, reply) => {
		const input = { ...request.body, name: request.body.name.trim(), email: request.body.email.trim().toLowerCase() };
		if (config.appsAdminEmail && input.email === config.appsAdminEmail) throw new HttpError(403, 'Registration is unavailable for this address.');
		const issued = await application.auth.registerWithPassword(input, browserSessionOptions(request));
		setSession(reply, issued.token, config.origin);
		return reply.code(201).send({ ok: true });
	});
	server.post<{ Body: { email: string; password: string } }>('/api/login', {
		config: { rateLimit: { max: 10, timeWindow: '15 minutes' } }, schema: { body: credentials },
	}, async (request, reply) => {
		try {
			const issued = await application.auth.issueTokenForProvider('password', { ...request.body, email: request.body.email.trim().toLowerCase() }, browserSessionOptions(request));
			if (!issued) throw new HttpError(401, 'Email or password is incorrect.');
			setSession(reply, issued.token, config.origin);
			return { ok: true };
		} catch (error) {
			return factorSignInError(error);
		}
	});
	server.post('/api/logout', async (request, reply) => {
		await requireUser(application, request);
		await application.auth.revokeCurrentToken();
		reply.clearCookie(sessionCookie, sessionCookieOptions(config.origin));
		return { ok: true };
	});
	registerNoteListing(server, application);
	server.get('/api/notes/stats', async request => {
		const user = await requireUser(application, request);
		return noteStats(application, user.id!);
	});
	server.post<{ Body: { title: string; body: string } }>('/api/notes', { schema: { body: noteBody }, preValidation: validateNoteWrite }, async (request, reply) => {
		const user = await requireUser(application, request);
		const note = await createOwnedNote(application, user.id!, request.body);
		return reply.code(201).send({ note: note.toJSON() });
	});
	registerNoteImport(server, application, config.notesImportOrigin);
	registerNotePage(server, application);
	await registerNotesGuide(server, config.origin);
	server.get<{ Params: { id: string } }>('/api/notes/:id', { schema: { params: noteParams } }, async request => {
		const user = await requireUser(application, request);
		const note = await Note.where({ id: request.params.id, owner: user.id }).first();
		if (!note) throw new HttpError(404, 'Note not found.');
		return { note: note.toJSON() };
	});
	server.get<{ Params: { id: string } }>('/api/notes/:id/overview', { schema: { params: noteParams } }, async request => {
		const user = await requireUser(application, request);
		const overview = await NoteOverview.findOwned(String(user.id), request.params.id);
		if (!overview) throw new HttpError(404, 'Note not found.');
		return { overview: overview.toJSON() };
	});
	server.patch<{ Params: { id: string }; Body: { title?: string; body?: string } }>('/api/notes/:id', { schema: { params: noteParams, body: notePatch }, preValidation: validateNoteWrite }, async request => {
		const user = await requireUser(application, request);
		const note = await mutateOwnedNote(application, user.id!, request.params.id, async record => {
			record.setFromRequest(request.body);
			await record.save();
		});
		await publishNoteChange(application, user.id!, request.params.id, 'updated');
		return { note: note.toJSON() };
	});
	server.delete<{ Params: { id: string } }>('/api/notes/:id', { schema: { params: noteParams } }, async request => {
		const user = await requireUser(application, request);
		try {
			await mutateOwnedNote(application, user.id!, request.params.id, note => note.delete());
		} catch (error) {
			if (hasErrorCode(error, 'ER_ROW_IS_REFERENCED_2')) throw new HttpError(409, "Remove this note's attachments first.");
			throw error;
		}
		await forgetNoteStats(application, user.id!);
		await publishNoteChange(application, user.id!, request.params.id, 'deleted');
		return { ok: true };
	});
	/** Routes direct model calls through ownership and the host's AI allowance. */
	server.post<{ Params: { id: string } }>('/api/notes/:id/summarise', { schema: { params: noteParams }, bodyLimit: 32 * 1024 }, async request => {
		const user = await requireUser(application, request);
		return summariseNote(user.id!, request.params.id, summaryAI, allowance, request.body, config.notesSummaryProviders);
	});
	/** Lists direct summary conversations under the viewer's saved note. */
	server.get<{ Params: { id: string } }>('/api/notes/:id/summaries', { schema: { params: noteParams } }, async (request, reply) => {
		const user = await requireUser(application, request);
		const summaries = await noteSummaryList(user.id!, request.params.id, new URL(request.url, 'http://notes.invalid').searchParams);
		return reply.header('Cache-Control', 'private, no-store').send(summaries);
	});
	/** Reads a saved direct summary transcript without exposing provider internals. */
	server.get<{ Params: { id: string; conversationId: string } }>('/api/notes/:id/summaries/:conversationId', { schema: {
		params: {
			type: 'object',
			required: ['id', 'conversationId'],
			properties: { ...noteParams.properties, conversationId: noteParams.properties.id },
		},
	} }, async (request, reply) => {
		const user = await requireUser(application, request);
		const history = await noteSummaryHistory(user.id!, request.params.id, request.params.conversationId, application.ai, new URL(request.url, 'http://notes.invalid').searchParams);
		return reply.header('Cache-Control', 'private, no-store').send(history);
	});
	registerNoteConversations(server, application, assistantAI, allowance, config);
	registerNoteGeneration(server, application, ai, allowance, config);
	await registerNoteAttachments(server, application, config.notesDisk,
		config.notesAttachmentMaxBytes ?? application.config.get<number>('notes.attachmentMaxBytes'), config.notesCapture);
	registerInAppRoutes(server, application);
	registerNoteWorkspaces(server, application);
	registerWorkspaceIntegration(server, application);
	registerWorkspaceRouteReference(server, application, config.origin, process.env.DB3_NOTES_MCP_WORKSPACE ?? '');
	registerWorkspaceFiles(server, application, config.notesDisk);
	registerWorkspaceAssistants(server, application, Boolean(assistantAI));
	const notificationMail = Boolean(config.notificationOutbox || config.notificationProvider);
	if (notificationMail || config.notesPush) registerNotificationDemo(server, application, { mail: notificationMail, push: Boolean(config.notesPush) });
	if (config.notesPush) registerWebPushDevices(server, application);
	registerCollaboration(server, application, config);
	/** Reports the current catalogue and management eligibility to the signed-in viewer. */
	server.get('/api/apps', async (request, reply) => {
		reply.header('Cache-Control', 'private, no-store');
		return application.apps.run(async () => {
			const user = await requireUser(application, request);
			return { apps: await application.apps.describe(), canManage: config.appsManageOnline && isNotesAdministrator(application, config, user) };
		});
	});
	/** Collects viewer-specific contributions using the authenticated session, never a client-supplied identity. */
	server.get('/api/app-navigation', async (request, reply) => {
		const user = await requireUser(application, request);
		reply.header('Cache-Control', 'private, no-store');
		return application.apps.navigation({ actor: { id: user.id! } });
	});
	/** Keeps host-wide lifecycle actions behind the configured single-process administrator policy. */
	server.post<{ Params: { id: string; action: string } }>('/api/app-management/:id/:action', async (request, reply) => {
		reply.header('Cache-Control', 'private, no-store');
		const user = await requireUser(application, request);
		if (!config.appsManageOnline || !isNotesAdministrator(application, config, user)) throw new HttpError(403, 'App management requires the configured administrator and a recent sign-in.');
		if (!['install', 'enable', 'disable', 'uninstall'].includes(request.params.action)) throw new HttpError(400, 'Unknown app action.');
		return { apps: await application.apps.manage(request.params.action as SubAppAction, request.params.id) };
	});
	registerAppRoutes(server, application.apps, async request => {
		const user = await requireUser(application, request);
		return { id: user.id! };
	});
	if (config.notesQueue) registerNotePreviews(server, application, config.notesQueue);
	registerNoteEvents(server, application);
	return server;
}
