import { App } from '@db3.ai/app';
import { defineCommand } from '@db3.ai/app/cli';
import { ensureAppKey } from '@db3.ai/app/security';

/** Prepares the local key without starting Notes or printing the credential. */
export const ensureApplicationKeyCommand = defineCommand({
	name: 'security:ensure-key',
	description: 'Prepare the application key in the local environment file.',
	needsApp: false,
	/** Uses the framework's normal validation before reporting success. */
	async handle() {
		const application = new App({ config: { security: { key: ensureAppKey() } } });
		try {
			void application.security;
			return 'Application key is configured.';
		} finally {
			await application.close();
		}
	},
});
