import type { CliCommand } from '@db3.ai/app/cli';
import { ActiveRecord } from '@db3.ai/app/db';
import { pruneJobRuns } from '@db3.ai/app/queue';

/** Expires the Notes job history under the framework's default retention policy. */
export const pruneNotesJobRunsCommand: CliCommand = {
	name: 'queue:prune-runs',
	description: 'Remove expired job runs and their diagnostic history.',
	/** Uses the existing Notes database and emits a count of expired runs. */
	async run(context) {
		const application = await context.app();
		const deleted = await ActiveRecord.withDb(application.db.knex, () => pruneJobRuns());
		context.write(JSON.stringify({ deleted }));
	},
};
