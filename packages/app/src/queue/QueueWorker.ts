import { waitForQueueDelay } from './waitForQueueDelay';
import { QueueWorkerReporter, type QueueWorkerPresence } from './QueueWorkerReporter';
import { unknownErrorMessage } from '@db3.ai/pure';

import type { Queue } from './Queue';
import type * as queue from './contracts';

export type { QueueLogger, QueueWorkerLifecycle, QueueWorkerOptions } from './contracts';

const DEFAULT_WORKER_INTERVAL_MS = 1000;
const MIN_WORKER_INTERVAL_MS = 100;
const DEFAULT_MAX_JOBS_PER_TICK = 5;
const MIN_MAX_JOBS_PER_TICK = 1;

/**
 * Consumes eligible named queues in round-robin order, executing one job per configured slot at a time.
 *
 * The worker intentionally owns only execution slots and lifecycle behavior. It delegates claims,
 * handler execution, retries, and failure recording back to Queue.
 */
export class QueueWorker implements queue.QueueWorkerLifecycle {
	/** This worker's slot in its presence row; a pool's slots share one row. */
	#presence: QueueWorkerPresence;
	/** Independent slots preserve existing claim, lease, fairness and presence semantics. */
	readonly #slots: QueueWorker[];
	/** Shared by a started pool's slots so an idle pool checks for work once per interval, not once per slot. */
	#gate: QueueSlotGate | null = null;
	#slotsStarted = false;
	#activeTick: Promise<void> | null = null;
	#activeJob: Promise<queue.QueueProcessResult | null> | null = null;
	#lastQueue: string | null = null;
	#stopping = false;
	readonly #queues: readonly string[] | '*';
	readonly #excludeQueues: ReadonlySet<string>;
	private readonly queue: string;
	#running = false;
	#waitController: AbortController | null = null;
	#loop: Promise<void> | null = null;
	/** Pending first claim, cancelled together with the idle wait during shutdown. */
	#startupTimer: NodeJS.Timeout | null = null;
	readonly #stagger: boolean;
	private readonly intervalMs: number;
	private readonly maxJobsPerTick: number;

	/** Creates a worker without starting its polling loop; workOnce can be used for bounded execution. */
	constructor(
		private readonly queueManager: Queue,
		selection: string | queue.QueueSelection = 'default',
		intervalMs?: number,
		maxJobsPerTick = Number(process.env.QUEUE_WORKER_MAX_JOBS_PER_TICK || DEFAULT_MAX_JOBS_PER_TICK),
		private readonly logger?: queue.QueueLogger,
		private readonly verbose = false,
		private readonly name?: string,
	) {
		const requested = typeof selection === 'string' ? { queues: [selection] } : selection;
		intervalMs ??= requested.intervalMs ?? Number(process.env.QUEUE_WORKER_INTERVAL_MS || DEFAULT_WORKER_INTERVAL_MS);
		const concurrency = requested.concurrency ?? 1;
		this.#stagger = requested.stagger ?? false;
		if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error('Worker concurrency must be an integer between 1 and 32.');
		this.#slots = concurrency === 1 ? [] : Array.from({ length: concurrency }, () => new QueueWorker(queueManager, { ...requested, concurrency: 1 }, intervalMs, maxJobsPerTick, logger, verbose, name));
		this.#queues = requested.queues === '*' ? '*' : normalizeQueueNames(requested.queues ?? ['default']);
		if (this.#queues !== '*' && this.#queues.length === 0) throw new Error('A worker must select at least one queue.');
		this.#excludeQueues = new Set(normalizeQueueNames(requested.excludeQueues ?? []));
		if (this.#queues !== '*' && this.#queues.every(name => this.#excludeQueues.has(name))) throw new Error('Worker queue exclusions leave no eligible queues.');
		this.queue = (this.#queues === '*' ? '*' : this.#queues.join(', '))
			+ (this.#excludeQueues.size ? ` excluding ${[...this.#excludeQueues].join(', ')}` : '');
		this.intervalMs = normalizeWorkerIntervalMs(intervalMs);
		this.maxJobsPerTick = normalizeMaxJobsPerTick(maxJobsPerTick);
		const reporter = new QueueWorkerReporter({ queues: this.#queues, excludeQueues: [...this.#excludeQueues] }, snapshot => this.queueManager.reportWorker(snapshot), this.logger, name);
		if (this.#slots.length) for (const slot of this.#slots) slot.#presence = reporter.lane();
		this.#presence = this.#slots.length ? { start() {}, update() {}, finished() {}, stop: async () => {} } : reporter.lane();
	}

	/**
	 * Starts backend-owned waiting, optionally spreading each slot's first claim across one interval.
	 */
	start(): void {
		if (this.#slots.length) {
			if (this.#activeJob) throw new Error('This queue worker is already processing a job.');
			this.#stopping = false;
			this.#slotsStarted = true;
			const gate = new QueueSlotGate(signal => this.queueManager.waitForWork({ queues: this.#queues, excludeQueues: [...this.#excludeQueues] }, { pollIntervalMs: this.intervalMs, signal }), this.intervalMs, this.logger, this.queue);
			this.#gate = gate;
			for (const slot of this.#slots) { slot.#gate = gate; slot.start(); }
			return;
		}
		if (this.#running || this.#startupTimer || this.#loop) return;
		this.#stopping = false;
		this.#waitController = new AbortController();

		const details: string[] = [];
		if (this.name) details.push(`worker ${JSON.stringify(this.name)}`);
		if (this.verbose) details.push(`interval ${this.intervalMs}ms, max ${this.maxJobsPerTick} jobs/tick`);
		this.logger?.info(`[queue] Worker started for "${this.queue}"${details.length ? ` (${details.join(', ')})` : ''}.`);
		this.#presence.start();
		if (this.#stagger) {
			this.#startupTimer = setTimeout(() => {
				this.#startupTimer = null;
				if (!this.#stopping) this.#beginWork();
			}, Math.floor(Math.random() * this.intervalMs));
		} else this.#beginWork();
	}

	/** Starts a serial claim/wait loop after the optional startup offset. */
	#beginWork(): void {
		this.#running = true;
		const loop = this.#run();
		this.#loop = loop;
		void loop.finally(() => {
			if (this.#loop === loop) this.#loop = null;
		});
	}

	/** Delegates idle waiting to Queue; transport failures back off rather than spin. */
	async #run(): Promise<void> {
		const signal = this.#waitController!.signal;
		while (!this.#stopping) {
			const tick = this.tick();
			this.#activeTick = tick;
			await tick;
			this.#activeTick = null;
			if (this.#stopping) break;
			if (this.#gate) {
				await this.#gate.wait(signal);
				continue;
			}
			try {
				await this.queueManager.waitForWork({ queues: this.#queues, excludeQueues: [...this.#excludeQueues] }, { pollIntervalMs: this.intervalMs, signal });
			} catch (error) {
				if (signal.aborted) break;
				this.logger?.error?.(`[queue] Worker wait failed for "${this.queue}". ${unknownErrorMessage(error)}`);
				await waitForQueueDelay(this.intervalMs, signal);
			}
		}
	}

	/**
	 * Stops future claims. An already-running job is allowed to finish.
	 */
	stop(): void {
		this.#stopping = true;
		this.#waitController?.abort();
		if (this.#startupTimer) clearTimeout(this.#startupTimer);
		this.#startupTimer = null;
		if (this.#slotsStarted) { this.#gate?.stop(); for (const slot of this.#slots) slot.stop(); return; }
		if (this.#activeJob) this.#presence.update('stopping'); else void this.#presence.stop();
		if (!this.#running) return;
		this.#running = false;
		this.logger?.info(`[queue] Worker stopped for "${this.queue}".`);
	}

	/**
	 * Stops future claims and waits for the current job, including timer-free execution.
	 */
	async stopAndDrain(): Promise<void> {
		this.stop();
		if (this.#slotsStarted) {
			await Promise.all(this.#slots.map(slot => slot.stopAndDrain()));
			await this.#gate?.stopped();
			this.#gate = null;
			this.#slotsStarted = false;
			return;
		}

		await this.#loop;
		if (this.#activeTick) {
			await this.#activeTick;
		}
		await this.#activeJob;
		await this.#presence.stop();
	}

	/**
	 * Processes at most one eligible job, rotating after each claim and skipping empty queues.
	 * Wildcard discovery is refreshed on every call, including after an idle poll.
	 * Concurrent calls are rejected so one worker cannot occupy multiple execution slots.
	 */
	async workOnce(options: queue.QueueWorkOptions = {}): Promise<queue.QueueProcessResult | null> {
		if (this.#activeJob || this.#slotsStarted) throw new Error('This queue worker is already processing a job.');
		if (this.#stopping) return null;
		this.#presence.start();
		const pending = this.#workOnce(options);
		this.#activeJob = pending;
		try {
			return await pending;
		} finally {
			this.#activeJob = null;
			if (this.#stopping || !this.#running) await this.#presence.stop();
			else this.#presence.update('idle');
		}
	}

	/** Resolves eligible names and delegates each atomic claim to the queue service. */
	async #workOnce(options: queue.QueueWorkOptions): Promise<queue.QueueProcessResult | null> {
		const names = (this.#queues === '*' ? [...new Set(await this.queueManager.queueNames())].sort() : [...this.#queues])
			.filter(name => !this.#excludeQueues.has(name));
		let start = 0;
		if (this.#lastQueue !== null) {
			const previous = names.indexOf(this.#lastQueue);
			start = previous >= 0 ? previous + 1 : names.findIndex(name => name > this.#lastQueue!);
			if (start < 0 || start >= names.length) start = 0;
		}
		for (let offset = 0; offset < names.length && !this.#stopping; offset++) {
			const name = names[(start + offset) % names.length]!;
			const result = await this.queueManager.workNextJob(name, {
				...options,
				onClaimed: job => {
					this.#lastQueue = name;
					// Work was waiting, so an idle slot checks for more at once rather than at the next interval.
					this.#gate?.claimed();
					this.#presence.update('busy', job.queue, String(job.id));
					options.onClaimed?.(job);
				},
			});
			if (result) {
				this.#lastQueue = name;
				this.#presence.finished(result.status);
				return result;
			}
		}
		return null;
	}

	/**
	 * Claims and processes the bounded set of jobs assigned to one polling tick.
	 */
	private async tick(): Promise<void> {
		let processedThisTick = 0;

		try {
			for (let processed = 0; processed < this.maxJobsPerTick && !this.#stopping; processed += 1) {
				const result = await this.workOnce({
					onClaimed: job => this.logClaimed(job),
				});

				if (!result) {
					this.logIdle(processedThisTick);
					break;
				}

				processedThisTick += 1;
				this.logResult(result);
			}

			if (processedThisTick >= this.maxJobsPerTick) {
				this.logTickLimit(processedThisTick);
			}
		} catch (error) {
			this.logger?.error?.(
				`[queue] Worker tick failed for "${this.queue}". ${unknownErrorMessage(error)}`,
			);
		}
	}

	/**
	 * Logs that the worker reached an idle poll.
	 *
	 * @param processedThisTick - Number of jobs processed before the queue became idle.
	 */
	private logIdle(processedThisTick: number): void {
		if (!this.verbose) return;

		const drained = processedThisTick > 0
			? ` after processing ${processedThisTick} ${plural('job', processedThisTick)}`
			: '';

		this.logger?.info(
			`[queue] Idle on "${this.queue}"${drained}; waiting for work (SQL poll ${this.intervalMs}ms).`,
		);
	}

	/**
	 * Logs that this tick hit the configured maximum jobs per tick.
	 *
	 * @param processedThisTick - Number of jobs processed during this tick.
	 */
	private logTickLimit(processedThisTick: number): void {
		if (!this.verbose) return;

		this.logger?.info(
			`[queue] Processed ${processedThisTick} ${plural('job', processedThisTick)} this tick; waiting for work (SQL poll ${this.intervalMs}ms).`,
		);
	}

	/**
	 * Logs the final outcome for a processed queue job.
	 *
	 * @param result - Queue processing result returned by the queue manager.
	 */
	private logResult(result: queue.QueueProcessResult): void {
		const job = result.job;
		const label = `${job.payload.job}#${job.id}`;

		if (result.status === 'succeeded') {
			this.logger?.info(
				`[queue] Processed ${label} on "${job.queue}".${this.verboseNextJobMessage(job)}`,
			);
			return;
		}

		if (result.status === 'released') {
			this.logger?.warn?.(
				`[queue] Released ${label} after attempt ${job.attempts}/${job.payload.maxTries}; retrying in ${result.delaySeconds ?? 0}s. ${unknownErrorMessage(result.error)}`,
			);
			return;
		}

		if (result.status === 'deferred') {
			this.logger?.warn?.(
				`[queue] Deferred ${label}; retrying in ${result.delaySeconds ?? 0}s. ${unknownErrorMessage(result.error)}`,
			);
			return;
		}

		if (result.status === 'lease_lost') {
			this.logger?.warn?.(
				`[queue] Stopped fenced ${label} attempt ${job.attempts}; lease ownership could not be confirmed. ${unknownErrorMessage(result.error)}`,
			);
			return;
		}

		this.logger?.error?.(
			`[queue] Failed ${label} after ${job.attempts}/${job.payload.maxTries} attempts. ${unknownErrorMessage(result.error)}`,
		);
	}

	/**
	 * Logs that a queue job has been claimed and is about to run.
	 *
	 * @param job - Claimed queue job.
	 */
	private logClaimed(job: queue.QueueJob): void {
		const label = `${job.payload.job}#${job.id}`;

		this.logger?.info(
			`[queue] Claimed ${label} on "${job.queue}" attempt ${job.attempts}/${job.payload.maxTries}.`,
		);

		if (!this.verbose) return;

		this.logger?.info(
			`[queue] Running ${label}; payload keys: ${payloadKeys(job)}; next on success: ${nextJobLabel(job) ?? 'none'}.`,
		);
	}

	/**
	 * Returns a verbose suffix describing the next chained job.
	 *
	 * @param job - Completed queue job.
	 * @returns Empty string or a sentence fragment for the next queued job.
	 */
	private verboseNextJobMessage(job: queue.QueueJob): string {
		if (!this.verbose) return '';

		const next = nextJobLabel(job);

		return next ? ` Queued next ${next}.` : ' No chained job remains.';
	}
}

export { QueueWorker as DatabaseQueueWorker };

/**
 * Lets a pool's idle slots share one wait for work. Slots that found nothing park here; after each
 * wait one parked slot checks for work. A claim wakes the next parked slot straight away, so a
 * backlog still spreads across every slot while an empty queue costs one check per interval.
 */
class QueueSlotGate {
	readonly #parked: Array<() => void> = [];
	readonly #controller = new AbortController();
	#arrived: (() => void) | null = null;
	readonly #loop: Promise<void>;

	constructor(
		private readonly waitForWork: (signal: AbortSignal) => Promise<void>,
		private readonly intervalMs: number,
		private readonly logger: queue.QueueLogger | undefined,
		private readonly label: string,
	) {
		this.#loop = this.#run();
	}

	/** Parks an idle slot until it should check for work, or until it stops. */
	wait(signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.#controller.signal.aborted) return Promise.resolve();
		return new Promise(resolve => {
			const release = () => { signal.removeEventListener('abort', release); const index = this.#parked.indexOf(release); if (index >= 0) this.#parked.splice(index, 1); resolve(); };
			signal.addEventListener('abort', release, { once: true });
			this.#parked.push(release);
			this.#arrived?.();
		});
	}

	/** A slot claimed a job: let one parked slot look for another. */
	claimed(): void {
		this.#parked[0]?.();
	}

	stop(): void {
		this.#controller.abort();
		this.#arrived?.();
		for (const release of [...this.#parked]) release();
	}

	/** Resolves once the shared wait has ended. */
	stopped(): Promise<void> {
		return this.#loop;
	}

	/** Waits for work only while some slot is parked, then wakes one of them. */
	async #run(): Promise<void> {
		const signal = this.#controller.signal;
		while (!signal.aborted) {
			if (!this.#parked.length) {
				await new Promise<void>(resolve => { this.#arrived = resolve; });
				this.#arrived = null;
				continue;
			}
			try {
				await this.waitForWork(signal);
			} catch (error) {
				if (signal.aborted) break;
				this.logger?.error?.(`[queue] Worker wait failed for "${this.label}". ${unknownErrorMessage(error)}`);
				await waitForQueueDelay(this.intervalMs, signal);
			}
			if (!signal.aborted) this.#parked[0]?.();
		}
	}
}

/** Validates and copies exact queue names so caller mutations cannot alter worker admission. */
function normalizeQueueNames(names: readonly string[]): string[] {
	if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim() || name !== name.trim() || name === '*')) {
		throw new Error('Queue names must be non-empty exact names; use queues: "*" to select all queues.');
	}
	return [...new Set(names)];
}

/**
 * Formats a singular or plural word for a count.
 *
 * @param word - Singular word to pluralize.
 * @param count - Number of items.
 * @returns Word with a simple plural suffix when needed.
 */
function plural(word: string, count: number): string {
	return count === 1 ? word : `${word}s`;
}

/**
 * Normalizes worker polling intervals so bad env or CLI values cannot create a hot loop.
 *
 * @param value - Requested interval in milliseconds.
 * @returns A safe polling interval in milliseconds.
 */
function normalizeWorkerIntervalMs(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return DEFAULT_WORKER_INTERVAL_MS;

	return Math.max(MIN_WORKER_INTERVAL_MS, Math.floor(value));
}

/**
 * Normalizes the per-tick job limit so workers always make bounded forward progress.
 *
 * @param value - Requested number of jobs to process per tick.
 * @returns A safe integer job limit.
 */
function normalizeMaxJobsPerTick(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return DEFAULT_MAX_JOBS_PER_TICK;

	return Math.max(MIN_MAX_JOBS_PER_TICK, Math.floor(value));
}

/**
 * Returns a readable list of payload keys for terminal output.
 *
 * @param job - Queue job whose payload data should be described.
 * @returns Comma-separated payload keys or none.
 */
function payloadKeys(job: queue.QueueJob): string {
	const keys = Object.keys(job.payload.data ?? {});

	return keys.length > 0 ? keys.join(', ') : 'none';
}

/**
 * Returns the next chained job name from a queue payload.
 *
 * @param job - Queue job whose chain should be inspected.
 * @returns Next chained job label or null.
 */
function nextJobLabel(job: queue.QueueJob): string | null {
	const [next] = job.payload.chained ?? [];

	return next ? serializedJobLabel(next) : null;
}

/**
 * Builds a terminal label for a serialized queued job.
 *
 * @param job - Serialized queued job.
 * @returns Readable job label.
 */
function serializedJobLabel(job: queue.SerializedQueuedJob): string {
	return job.displayName || job.job;
}
