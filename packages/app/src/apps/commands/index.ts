import { defineCommand } from '../../cli';
import { listApps } from './listApps';
import { installApp } from './installApp';
import { enableApp } from './enableApp';
import { disableApp } from './disableApp';
import { uninstallApp } from './uninstallApp';
import { rollbackApp } from './rollbackApp';
import { makeAppMigration } from './makeAppMigration';
import { checkAppBoundaries, formatAppBoundaries } from '../checkAppBoundaries';

export { listApps, installApp, enableApp, disableApp, uninstallApp, makeAppMigration, rollbackApp };

/** CLI adapters for the same app-management operations used by programmatic and visual clients. */
export const appsCommands = [
	defineCommand({
		name: 'apps:list', description: 'Inspect app definitions and installation state.',
		options: [{ name: 'json', type: 'boolean', description: 'Print the portable JSON catalogue.' }],
		handle: listApps,
	}),
	defineCommand({
		name: 'apps:check', description: 'Check that apps reach each other only through their contracts, and that ARCHITECTURE.md still describes them. Starts nothing.', needsApp: false,
		options: [
			{ name: 'json', type: 'boolean', description: 'Print the report as JSON.' },
			{ name: 'accept', type: 'boolean', description: 'Record the current apps and services in ARCHITECTURE.md, after updating it.' },
		],
		/** Reads the project's apps and their imports. */
		handle: (_parameters, { directory, options }) => ({ report: checkAppBoundaries(directory, options.accept === true), json: options.json === true }),
		formatResult: ({ report, json }) => json ? JSON.stringify(report, null, 2) : formatAppBoundaries(report),
		exitCode: ({ report }) => report.problems.length || report.drift ? 1 : 0,
	}),
	defineCommand({
		name: 'apps:make-migration', description: 'Generate a local app migration without changing the database.',
		parameters: [{ name: 'id', required: true }, { name: 'name', required: false }],
		options: [
			{ name: 'retire', type: 'boolean', description: 'Record removed fields and tables as retired instead of dropping them.' },
			{ name: 'drop-retired', type: 'boolean', description: 'Drop what earlier releases retired.' },
			{ name: 'unique-indexes', type: 'boolean', description: 'Add reviewed unique indexes to columns that already hold rows.' },
		],
		/** Delegates development source generation to the app-owned migration manager. */
		handle: (parameters, { options }) => makeAppMigration(parameters.id!, parameters.name, { retire: options.retire === true, dropRetired: options['drop-retired'] === true, addUniqueIndexes: options['unique-indexes'] === true }),
	}),
	...[
		['install', installApp], ['enable', enableApp], ['disable', disableApp], ['uninstall', uninstallApp], ['rollback', rollbackApp],
	].map(([action, operation]) => defineCommand({
		name: `apps:${action}`, description: `${action} a registered app in a stopped maintenance process.`,
		parameters: [{ name: 'id', required: true }],
		/** Maps CLI input to the normal service action. */
		handle: parameters => (operation as typeof installApp)(parameters.id!),
	})),
];
