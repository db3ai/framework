import type { App } from '@db3.ai/app';
import type { CliCommand, CliCommandContext } from '@db3.ai/app/cli';
import { ActiveRecord } from '@db3.ai/app/db';
import { QueueableJob, QueueTerminalError, RunnableJob } from '@db3.ai/app/queue';
import { readConfig } from '../config';
import { Note } from '../models/Note';

const recordedSummary = 'demo.record-workspace-summary';
const summaryTenant = 'notes-workspace';
const summaryChainQueue = 'notes-summary-chain';
const summaryBatchQueue = 'notes-summary-batch';

/** Submits a recorded count through the enabled Notes summary worker. */
export const recordWorkspaceSummaryCommand: CliCommand = {
	name: 'queue:record-summary',
	description: 'Queue a Notes summary with retained progress and diagnostics.',
	/** Returns both identities after the saved run and queue delivery are durable. */
	async run(context) {
		if (!readConfig().notesWorkspaceSummary) throw new Error('Enable the Notes workspace summary.');
		const application = await context.prepareApp();
		const run = recordedSummaryJob(application).create({ tenantId: summaryTenant, input: {} });
		const deliveryId = await ActiveRecord.withDb(application.db.knex, () => application.queue.dispatch(run, { queue: 'notes-scheduled' }));
		if (!run.id) throw new Error('The recorded Notes summary is unavailable.');
		context.write(JSON.stringify({ runId: run.id, deliveryId: String(deliveryId) }));
	},
};

/** Cancels a waiting receipt through the configured Notes queue and run store. */
export const cancelDeliveryCommand: CliCommand = {
	name: 'queue:cancel-delivery',
	description: 'Cancel a waiting delivery and retain its recorded outcome.',
	arguments: [{ name: 'delivery-id', required: true }],
	/** Reports whether the delivery was removed or an interrupted cancellation was settled. */
	async run(context) {
		const application = await context.prepareApp();
		const cancelled = await application.queue.cancel(context.args[0]!);
		context.write(JSON.stringify({ cancelled }));
	},
};

/** Binds job execution to the same Notes model used by the scheduled summary. */
function recordedSummaryJob(application: App) {
	return class RecordWorkspaceSummary extends RunnableJob {
		static readonly jobName = recordedSummary;

		/** Counts the current Notes rows and records the result before acknowledging the run. */
		override async handle(): Promise<void> {
			const noteCount = await ActiveRecord.withDb(application.db.knex, () => Note.query().count());
			await this.checkpoint(run => {
				run.completed = 1;
				run.total = 1;
				run.result = { noteCount };
			});
			await this.log('Counted saved notes', { noteCount });
		}
	};
}

/** Checks an optional operator expectation before making the workspace summary available to the chain. */
function workspaceSummaryJob(application: App) {
	/** Reads the workspace's aggregate through the same model as Notes HTTP. */
	return class RefreshWorkspaceSummary extends QueueableJob<{ expectedCount?: number }> {
		static readonly jobName = 'demo.refresh-workspace-summary';

		/** Saves the optional expected count with the dispatch. */
		constructor(data: { expectedCount?: number } = {}) { super(data); }

		/** Writes the aggregate to the trusted worker log. */
		async handle(): Promise<void> {
			const count = await ActiveRecord.withDb(application.db.knex, () => Note.query().count());
			const expected = this.data.expectedCount;
			if (expected !== undefined && Number(count) !== expected) {
				throw new QueueTerminalError(`Expected ${expected} saved notes. Found ${count}.`);
			}
			application.log.info(`Notes workspace summary: ${count} saved notes`);
		}
	};
}

/** Checks the expected count in one job before releasing the separate summary job. */
export const chainWorkspaceSummaryCommand: CliCommand = {
	name: 'queue:chain-summary',
	description: 'Check the saved note count before publishing a workspace summary.',
	arguments: [{ name: 'expected', required: true }],
	/** Reports the receipt of the first step on the configured transport. */
	async run(context) {
		const { queue, jobs } = await summarySubmissions(context);
		const deliveryId = await queue.chain(jobs, {
			queue: summaryChainQueue,
			maxTries: 1,
		});
		context.write(JSON.stringify({ deliveryId: String(deliveryId) }));
	},
};

/** Queues the count check and summary independently on the configured transport. */
export const batchWorkspaceSummaryCommand: CliCommand = {
	name: 'queue:batch-summary',
	description: 'Submit a count check and a workspace summary independently.',
	arguments: [{ name: 'expected', required: true }],
	/** Reports both delivery receipts in input order. */
	async run(context) {
		const { queue, jobs } = await summarySubmissions(context);
		const deliveryIds = await queue.batch(jobs, { queue: summaryBatchQueue, maxTries: 1 });
		context.write(JSON.stringify({ deliveryIds: deliveryIds.map(String) }));
	},
};

/** Prepares the same two jobs for either submission contract after Notes is admitted. */
async function summarySubmissions(context: CliCommandContext) {
	const input = context.args[0] ?? '';
	const expectedCount = Number(input);
	if (!input || /\D/.test(input) || !Number.isSafeInteger(expectedCount)) throw new Error('Supply a valid expected note count.');
	if (!readConfig().notesWorkspaceSummary) throw new Error('Enable the Notes workspace summary.');
	const application = await context.prepareApp();
	const Summary = workspaceSummaryJob(application);
	return { queue: application.queue, jobs: [new Summary({ expectedCount }), new Summary()] };
}

/** Registers a scheduled workspace summary in both Notes worker and console processes. */
export function registerWorkspaceSummary(application: App): void {
	const RefreshWorkspaceSummary = workspaceSummaryJob(application);
	application.queue.registerJob(RefreshWorkspaceSummary);
	application.queue.registerJob(recordedSummaryJob(application));
	application.scheduler.job(RefreshWorkspaceSummary).name('demo.workspace-summary').hourly().onQueue('notes-scheduled');
}
