import type { CliConfig } from '@db3.ai/app/cli';
import { databaseCommands } from '@db3.ai/app/db/commands';
import { appsCommands } from '@db3.ai/app/apps/commands';
import { RedisQueueDriver } from '@db3.ai/app/queue';
import { bootApplication, createApplication, loadNotesCatalogue } from './app';
import { readConfig } from './config';
import { registerNotePreviewHandler } from './http/notePreviews';
import { proxyRoutesCommand } from './http/proxyRoutesCommand';
import { reconcileNoteProviderHoldCommand, recoverLegacyNoteProviderHoldCommand } from './ai/noteProviderBudget';
import { usageCommands } from './billing/usageCommands';
import { creditCommand } from './billing/creditCommand';
import { invoiceCommand } from './billing/invoiceCommand';
import { noteHandoffCommand, noteHandoffPreviewCommand } from './ai/noteHandoff';
import { intercomCommand } from './notifications/intercomCommand';
import { ensureApplicationKeyCommand } from './auth/ensureApplicationKeyCommand';
import { notesStripeProvider } from './billing/notesStripeProvider';
import { pruneNotesJobRunsCommand } from './workflow/pruneNotesJobRuns';
import { resolveLocalTimeCommand } from './workflow/resolveLocalTimeCommand';
import { notesWorkerPools } from './workflow/workerPools';
import { batchWorkspaceSummaryCommand, cancelDeliveryCommand, chainWorkspaceSummaryCommand, recordWorkspaceSummaryCommand } from './workflow/registerWorkspaceSummary';

/** Composes the selected console backend with the same preview handler used by the dedicated role. */
async function createConsoleApplication() {
	const config = readConfig();
	const billing = { provider: await notesStripeProvider() };
	if ((process.env.QUEUE_DRIVER?.trim() || process.env.QUEUE_CONNECTION?.trim()) !== 'redis') {
		return createApplication(config, { billing });
	}
	const driver = new RedisQueueDriver({
		url: process.env.QUEUE_REDIS_URL?.trim() || process.env.REDIS_URL?.trim() || config.notesQueue?.url || 'redis://127.0.0.1:6379',
		keyPrefix: process.env.QUEUE_REDIS_PREFIX?.trim() || config.notesQueue?.prefix || 'platform:queue',
		connectionTimeoutMs: 2_000,
	});
	const application = createApplication(config, { billing, queue: { driver, ownsDriver: true, queueMonitor: false } });
	registerNotePreviewHandler(application, application.queue, driver);
	return application;
}

/** App configuration for the framework CLI; service modules own command execution. */
export default {
	/** Includes the bundled workspace routes in offline catalogue commands without booting workers. */
	async createApp() {
		const application = await createConsoleApplication();
		try {
			await loadNotesCatalogue(application);
			return application;
		} catch (error) {
			await application.close();
			throw error;
		}
	},
	/** Prepares installed apps and their schedules for operational commands. */
	prepareApp: application => bootApplication(application, readConfig()),
	queue: { workers: notesWorkerPools },
	commands: [...databaseCommands, ...appsCommands, ensureApplicationKeyCommand, reconcileNoteProviderHoldCommand, recoverLegacyNoteProviderHoldCommand, ...usageCommands, creditCommand, invoiceCommand, noteHandoffCommand, noteHandoffPreviewCommand, intercomCommand, pruneNotesJobRunsCommand, resolveLocalTimeCommand, proxyRoutesCommand, recordWorkspaceSummaryCommand, cancelDeliveryCommand, chainWorkspaceSummaryCommand, batchWorkspaceSummaryCommand],
} satisfies CliConfig;
