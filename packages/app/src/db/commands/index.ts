import { defineCommand } from '../../cli';
import migrate from './migrate';
import check from './check';
import inspectSchema from './inspectSchema';
import makeMigration from './makeMigration';

export { migrate, check, inspectSchema, makeMigration };

/** Explicit service command index; action files remain directly importable programmatic operations. */
export const databaseCommands = [
	defineCommand({
		name: 'db:migrate', description: 'Apply committed pending database migrations.',
		options: [{ name: 'baseline-if-matching', type: 'boolean', description: 'Record migrations for an untracked database whose schema matches.' }],
		/** Maps the operator's adoption request to the normal migration manager. */
		handle: (_parameters, { options }) => migrate({ baselineIfMatching: options['baseline-if-matching'] === true }),
	}),
	defineCommand({ name: 'db:check', description: 'Check model, snapshot and live database consistency.', handle: check, exitCode: result => result.matches ? 0 : 1 }),
	defineCommand({
		name: 'db:schema-inspect', description: 'Inspect live MariaDB metadata for a version-one snapshot.',
		parameters: [{ name: 'snapshot', required: true }],
		/** Reads the explicit snapshot path passed through the framework CLI. */
		handle: parameters => inspectSchema(String(parameters.snapshot)),
		/** Signals catalog differences while preserving the structured report on stdout. */
		exitCode: result => result.schemaMatches ? 0 : 1,
	}),
	defineCommand({
		name: 'db:make-migration', description: 'Generate a migration and snapshot from model changes.',
		parameters: [{ name: 'name' }],
		options: [
			{ name: 'retire', type: 'boolean', description: 'Record removed fields and tables as retired instead of dropping them.' },
			{ name: 'drop-retired', type: 'boolean', description: 'Drop what earlier releases retired.' },
			{ name: 'unique-indexes', type: 'boolean', description: 'Add reviewed unique indexes to columns that already hold rows.' },
		],
		/** Maps the CLI name and flags to the action's normal options object. */
		handle: (parameters, { options }) => makeMigration({ name: parameters.name, retire: options.retire === true, dropRetired: options['drop-retired'] === true, addUniqueIndexes: options['unique-indexes'] === true }),
		exitCode: result => result.blocked ? 1 : 0,
	}),
];
