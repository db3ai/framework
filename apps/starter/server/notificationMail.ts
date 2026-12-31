import { lstat, mkdir } from 'node:fs/promises';
import { createMailTransportFromEnv, FileMailTransport, type MailOptions } from '@db3.ai/app/mail';
import type { StarterConfig } from './config';

const localHosts = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** Selects the file outbox or a local HTTP mail simulator for the Notes demo. */
export function notificationMail(config: StarterConfig, env: NodeJS.ProcessEnv = process.env): MailOptions | undefined {
	const { notificationOutbox, notificationProvider } = config;
	if (!notificationOutbox && !notificationProvider) return;
	requireLocalMailHost(config);
	if (notificationOutbox) {
		if (notificationProvider) throw new Error('Select a Notes notification outbox or provider.');
		return { transport: new FileMailTransport({ directory: notificationOutbox }) };
	}
	return loopbackMailOptions(notificationProvider, env);
}

/** Checks the app's public origin and listener before enabling a Notes mail example. */
export function requireLocalMailHost(config: StarterConfig): void {
	if (config.production || !localHosts.includes(new URL(config.origin).hostname) || !localHosts.includes(config.host)) {
		throw new Error('The Notes mail demo requires a local development host.');
	}
}

/** Uses the production mail adapter against a configured loopback provider. */
export function loopbackMailOptions(provider: string | undefined, env: NodeJS.ProcessEnv = process.env): MailOptions & { from: string } {
	if (provider !== 'resend' && provider !== 'mailgun') throw new Error('Select resend or mailgun for the Notes mail provider.');
	const endpointName = provider === 'resend' ? 'RESEND_BASE_URL' : 'MAILGUN_BASE_URL';
	const base = env[endpointName];
	const endpoint = base && URL.canParse(base) ? new URL(base) : undefined;
	if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || !localHosts.includes(endpoint.hostname) ||
		endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
		throw new Error('The Notes mail provider requires a loopback ' + endpointName + '.');
	}
	return {
		from: env.MAIL_FROM || 'Platform <no-reply@platform.local>',
		transport: createMailTransportFromEnv({ ...env, MAIL_TRANSPORT: provider }),
	};
}

/** Prepares an explicit private file outbox before either web or worker admission. */
export async function prepareNotificationOutbox(directory: string): Promise<void> {
	await mkdir(directory, { mode: 0o700, recursive: true });
	const info = await lstat(directory);
	if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('The Notes notification outbox must be a private directory.');
}
