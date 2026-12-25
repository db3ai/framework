import { runQueueConsole } from '@db3.ai/app/queue';
import { bootApplication, createApplication } from './app';
import { readConfig } from './config';
import { createNotePreviews, notesPreviewQueue } from './http/notePreviews';
import { notesStripeProvider } from './billing/notesStripeProvider';

const config = readConfig();
const application = createApplication(config, { billing: { provider: await notesStripeProvider() } });
if (process.argv[2] === 'notes:previews') {
	await runPreviewWorker();
} else {
	await runQueueConsole({ app: () => application, bootstrap: () => bootApplication(application, config) });
}

/** Runs only the configured Redis preview pool and drains it before closing framework services. */
async function runPreviewWorker() {
	const { notesQueue, notesRealtime } = config;
	if (process.argv.length !== 3 || !notesQueue?.workers || (notesRealtime && !notesRealtime.url)) {
		throw new Error('The Notes preview worker requires a Redis queue and the URL for any configured realtime relay.');
	}
	let stop!: () => void;
	const stopped = new Promise<void>(resolve => { stop = resolve; });
	// Keep the app's handlers registered so provider tracing defers exit until the worker drains.
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	try {
		await bootApplication(application, config);
		const { queue, driver } = createNotePreviews(application, notesQueue);
		try {
			const worker = queue.startWorker({ queues: [notesPreviewQueue], concurrency: notesQueue.workers }, { force: true });
			if (!worker) throw new Error('Could not start the Notes preview worker.');
			console.log('DB3 Notes preview worker ready.');
			await stopped;
			await worker.stopAndDrain();
		} finally {
			await driver.close();
		}
	} finally {
		try { await application.close(); }
		finally {
			process.removeListener('SIGINT', stop);
			process.removeListener('SIGTERM', stop);
		}
	}
}
