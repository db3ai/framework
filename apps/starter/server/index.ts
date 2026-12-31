import { fileURLToPath } from 'node:url';
import { registerHttpDrain } from '@db3.ai/app/server';
import { parseQueueConsoleArgs, processQueues, queueConsoleOptionNumber, queueConsoleSelections, type QueueWorker } from '@db3.ai/app/queue';
import staticFiles from '@fastify/static';
import { createApplication } from './app';
import { readConfig } from './config';
import { createServer } from './http/createServer';
import { accountPageHeaders } from './http/accountPageHeaders';
import { notesStripeProvider } from './billing/notesStripeProvider';
import { notesWorkerPools } from './workflow/workerPools';

const config = readConfig();
const application = createApplication(config, { billing: { provider: await notesStripeProvider() } });
const server = await createServer(application, config);
if (config.production) {
	server.addHook('onRequest', async (request, reply) => {
		const path = request.url.split('?', 1)[0] ?? '';
		if (Object.hasOwn(accountPageHeaders, path)) reply.headers(accountPageHeaders[path]!);
	});
	await server.register(staticFiles, { root: fileURLToPath(new URL('../dist', import.meta.url)) });
	server.setNotFoundHandler((request, reply) => {
		if (request.url.startsWith('/api/')) return reply.code(404).send({ message: 'Route not found.' });
		return reply.sendFile('index.html');
	});
}

const workers: QueueWorker[] = [];
server.addHook('onClose', async () => {
	try { await Promise.all(workers.map(worker => worker.stopAndDrain())); }
	finally { await application.close(); }
});

/** Starts configured Notes pools inside the web host and records each one for shutdown. */
function startWorkers(): void {
	const profile = processQueues();
	if (!profile || process.env.QUEUE_WORKER === 'false') return;
	const named = process.env.DB3_NOTES_WORKER_POOLS?.trim();
	const driver = process.env.QUEUE_DRIVER || process.env.QUEUE_CONNECTION || 'database';
	if (named && driver !== 'database') throw new Error('Embedded Notes worker pools require the database queue.');
	const parsed = parseQueueConsoleArgs(named ? ['queue:work', `--pool=${named}`] : ['queue:work']);
	const selections = named ? queueConsoleSelections(parsed, notesWorkerPools) : [profile];
	if (named && profile.queues !== '*') {
		const admitted = new Set(profile.queues);
		if (selections.some(pool => pool.queues === '*' || pool.queues?.some(queue => !admitted.has(queue)))) {
			throw new Error('The Notes worker pools must use queues assigned to this process.');
		}
	}
	for (const selection of selections) {
		const worker = application.queue.startWorker(selection, {
			logger: application.log,
			intervalMs: queueConsoleOptionNumber(parsed, 'interval', process.env.QUEUE_WORKER_INTERVAL_MS),
			maxJobsPerTick: queueConsoleOptionNumber(parsed, 'max-jobs', process.env.QUEUE_WORKER_MAX_JOBS_PER_TICK),
		});
		if (worker) workers.push(worker);
	}
}

const drainHttp = registerHttpDrain(server);
let stopping = false;

/** Stops HTTP and queue admission together before waiting for their in-flight work. */
function shutdown(): Promise<void> {
	if (!stopping) {
		stopping = true;
		for (const worker of workers) worker.stop();
	}
	return drainHttp();
}

// Keep the host's signal handler present while SDK tracing also shuts down.
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
try {
	await server.listen({ host: config.host, port: config.port });
	if (!stopping) {
		startWorkers();
		console.log(`DB3 API ready. Open ${config.origin}`);
	}
} catch {
	console.error('Could not start. Check HOST, PORT and database configuration.');
	await shutdown();
	process.exitCode = 1;
}
