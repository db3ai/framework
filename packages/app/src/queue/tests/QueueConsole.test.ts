import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseQueueConsoleArgs, queueConsoleOptionNumber, queueConsoleWorkerProcessTitle, queueConsoleSelection, queueConsoleSelections, runQueueConsole } from '@db3.ai/app/queue';

describe('queue console options', () => {
	it('selects multiple exact queues and applies exclusions without changing the default', () => {
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--queue=default']))).toEqual({ queues: ['default'], excludeQueues: [] });
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--queues=default,articles', '--exclude-queues=articles']))).toEqual({ queues: ['default', 'articles'], excludeQueues: ['articles'] });
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--queues=*']))).toEqual({ queues: '*', excludeQueues: [] });
	});

	it('takes the queues the app profile gives the process when no queue flag is passed', () => {
		vi.stubEnv('DB3_QUEUES', 'flows, mail');
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work']))).toEqual({ queues: ['flows', 'mail'], excludeQueues: [] });
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--queue=default']))).toEqual({ queues: ['default'], excludeQueues: [] });
		vi.stubEnv('DB3_QUEUES', '*');
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--exclude-queues=mail']))).toEqual({ queues: '*', excludeQueues: ['mail'] });
		vi.stubEnv('DB3_QUEUES', '');
		expect(() => queueConsoleSelection(parseQueueConsoleArgs(['queue:work']))).toThrow('takes no queues');
		vi.unstubAllEnvs();
	});

	it('uses checked-in pool admission and rejects ambiguous or unknown pool selections', () => {
		const general = { queues: '*' as const, excludeQueues: ['articles', 'article-images'] };
		expect(queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--pool=general']), { general })).toEqual(general);
		expect(() => queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--pool=unknown']), { general })).toThrow('Unknown worker pool');
		expect(() => queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--pool=general', '--queues=*']), { general })).toThrow('cannot be combined');
		expect(() => queueConsoleSelection(parseQueueConsoleArgs(['queue:work', '--queue=a', '--queues=b']))).toThrow('not both');
	});

	it('runs several checked-in pools in one process, each keeping its own admission', () => {
		const articles = { queues: ['articles'], concurrency: 4 };
		const health = { queues: ['site-health'] };
		expect(queueConsoleSelections(parseQueueConsoleArgs(['queue:work', '--pool=articles,health']), { articles, health })).toEqual([articles, health]);
		expect(queueConsoleSelections(parseQueueConsoleArgs(['queue:work', '--pool=articles']), { articles })).toEqual([articles]);
		expect(() => queueConsoleSelections(parseQueueConsoleArgs(['queue:work', '--pool=articles,nope']), { articles })).toThrow('Unknown worker pool');
		expect(() => queueConsoleSelections(parseQueueConsoleArgs(['queue:work', '--pool=articles,,health']), { articles, health })).toThrow('distinct pool names');
		expect(() => queueConsoleSelections(parseQueueConsoleArgs(['queue:work', '--pool=articles,health', '--queues=*']), { articles, health })).toThrow('cannot be combined');
	});

	it.each(['--queues', '--queues=', '--exclude-queues', '--pool='])('rejects missing selection values: %s', flag => {
		expect(() => queueConsoleSelection(parseQueueConsoleArgs(['queue:work', flag]))).toThrow('requires a non-empty value');
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('ignores blank numeric values instead of treating them as zero', () => {
		const parsed = parseQueueConsoleArgs(['queue:work', '--interval=']);
		const missing = parseQueueConsoleArgs(['queue:work']);

		expect(queueConsoleOptionNumber(parsed, 'interval')).toBeUndefined();
		expect(queueConsoleOptionNumber(missing, 'interval', '')).toBeUndefined();
	});

	it('parses numeric option values', () => {
		const parsed = parseQueueConsoleArgs(['queue:work', '--interval=5000', '--max-jobs', '3']);

		expect(queueConsoleOptionNumber(parsed, 'interval')).toBe(5000);
		expect(queueConsoleOptionNumber(parsed, 'max-jobs')).toBe(3);
	});

	it('defaults long-running worker process titles to queue-worker', () => {
		const previous = process.env.QUEUE_WORKER_NAME;

		delete process.env.QUEUE_WORKER_NAME;

		try {
			const parsed = parseQueueConsoleArgs(['queue:work']);

			expect(queueConsoleWorkerProcessTitle(parsed)).toBe('queue-worker');
		} finally {
			if (previous === undefined) {
				delete process.env.QUEUE_WORKER_NAME;
			} else {
				process.env.QUEUE_WORKER_NAME = previous;
			}
		}
	});

	it('uses explicit worker process names before environment defaults', () => {
		const previous = process.env.QUEUE_WORKER_NAME;

		process.env.QUEUE_WORKER_NAME = 'env-worker';

		try {
			const envParsed = parseQueueConsoleArgs(['queue:work']);
			const cliParsed = parseQueueConsoleArgs(['queue:work', '--name=cli-worker']);

			expect(queueConsoleWorkerProcessTitle(envParsed)).toBe('env-worker');
			expect(queueConsoleWorkerProcessTitle(cliParsed)).toBe('cli-worker');
		} finally {
			if (previous === undefined) {
				delete process.env.QUEUE_WORKER_NAME;
			} else {
				process.env.QUEUE_WORKER_NAME = previous;
			}
		}
	});

	it('replays a persisted failed job through the queue console', async () => {
		const retryFailed = vi.fn(async () => 10271);
		const close = vi.fn(async () => {});

		vi.spyOn(console, 'log').mockImplementation(() => {});

		await runQueueConsole({
			app: () => ({
				queue: {
					retryFailed,
				} as never,
				close,
			}),
		}, [
			'queue:retry',
			'206',
			'--queue=articles',
			'--tries=10',
		]);

		expect(retryFailed).toHaveBeenCalledWith('206', {
			queue: 'articles',
			delaySeconds: undefined,
			maxTries: 10,
		});
		expect(close).toHaveBeenCalledOnce();
	});
});
