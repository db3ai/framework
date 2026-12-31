import { app } from '../../server';
import type { MigrateOptions, MigrateResult } from '../migrations/contracts';

/**
 * Applies the active app's committed pending migrations, then saves its models' field settings
 * for db3 Cloud's Database view, and returns the migration results.
 * @param options - Whether to adopt a matching untracked schema.
 * @returns Applied and baselined filenames without terminal formatting.
 */
export default async function migrate(options: MigrateOptions = {}): Promise<MigrateResult> {
	const migrations = app().db.migrations;
	const result = await migrations.migrate(options);
	await migrations.writeFieldSettings();
	return options.baselineIfMatching ? { ...result, baselined: result.baselined ?? [] } : result;
}
