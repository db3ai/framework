import { createClient, type RedisArgument, type RedisClientOptions, type RedisClientType } from '@redis/client';
import { unknownErrorMessage } from '@db3.ai/pure';
import { randomUUID } from 'node:crypto';

import type * as queue from '../contracts';
import { jobEnvelopeHasPrefix } from '../jobEnvelopeHasPrefix';
import { parseCancellationReceipt, savedRunReference, type SavedRunReference } from '../cancelSavedRun';
import * as scripts from './redisQueueScripts';

type RedisCommandArgument = string | number;
type ResolvedRedisQueueDriverOptions = Required<Pick<queue.RedisQueueDriverOptions, 'host' | 'port' | 'keyPrefix' | 'connectionTimeoutMs'>> & queue.RedisQueueDriverOptions;

interface RedisQueuedJobRecord<TData = Record<string, unknown>> {
	queue: string;
	attempts: number;
	payload: queue.JobEnvelope<TData>;
	availableAt: number;
	reservedAt: number | null;
	createdAt: number;
}

interface RedisFailedJobRecord {
	id: string;
	connection: string;
	queue: string;
	payload: queue.JobEnvelope<Record<string, unknown>>;
	exception: string;
	failedAt: string;
}

/** Private claim identity bound to the job object supplied to a worker. */
interface RedisReservation {
	id: string;
	queue: string;
	token: string;
	result?: { json: string; ttlMs: number; afterCommit?: () => void | Promise<void> };
}

/** Active work or a retained result, without access to reservation ownership. */
export type RedisJobSnapshot =
	| { status: 'queued'; payload: queue.JobEnvelope }
	| { status: 'succeeded'; payload: queue.JobEnvelope; result: unknown };

/**
 * Queue driver that stores pending, delayed, reserved, and failed jobs in Redis.
 *
 * @example
 * ```ts
 * const queue = new Queue(db, {
 * 	driverName: 'redis',
 * 	redis: {
 * 		url: 'redis://127.0.0.1:6379',
 * 		keyPrefix: 'app:queue',
 * 	},
 * });
 * ```
 */
export class RedisQueueDriver implements queue.QueueDriver {
	readonly name = 'redis';
	readonly #client: RedisClientType;
	readonly #options: ResolvedRedisQueueDriverOptions;
	#connecting: Promise<RedisClientType> | null = null;
	/** Lease tokens stay on the driver side of the public processing result. */
	readonly #leases = new WeakMap<queue.QueueJob<unknown>, RedisReservation>();
	/** Owned idle sockets; close() interrupts them before closing ordinary commands. */
	readonly #blockingClients = new Set<RedisClientType>();

	/**
	 * Creates a Redis-backed queue driver.
	 *
	 * @param options - Redis connection and key options.
	 */
	constructor(options: queue.RedisQueueDriverOptions = {}) {
		this.#options = resolveRedisOptions(options);
		this.#client = createClient(redisClientOptions(this.#options));
		this.#client.on('error', (): void => {});
	}

	/**
	 * Persists a job into Redis and schedules it for immediate or delayed processing.
	 *
	 * @param job - Queue job payload and scheduling data.
	 * @returns Redis queue job id.
	 */
	async push<TData extends Record<string, unknown>>(
		job: queue.QueueDriverPushInput<TData>,
	): Promise<queue.QueueJobId> {
		const record = redisJobRecord(job);
		const id = await this.#command<string | number>([
			'EVAL',
			scripts.push,
			5,
			this.#idKey(),
			this.#jobsKey(),
			this.#readyKey(job.queue),
			this.#delayedKey(job.queue),
			this.#key('wake'),
			JSON.stringify(record),
			job.delaySeconds,
			record.availableAt,
			job.queue,
		]);

		return String(id);
	}

	/**
	 * Discovers queue names from ready/delayed/reserved keys without reading payloads.
	 * SCAN includes existing queues written before this capability was introduced.
	 */
	async queueNames(): Promise<string[]> {
		const prefix = `${this.#key('queues')}:`;
		const pattern = prefix.replace(/[\\*?\[\]]/g, '\\$&') + '*';
		const names = new Set<string>();
		let cursor = '0';
		do {
			const [next, keys] = await this.#command<[string, string[]]>(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 100]);
			cursor = String(next);
			for (const key of keys) {
				if (!key.startsWith(prefix)) continue;
				const suffix = key.slice(prefix.length).match(/^(.*):(ready|delayed|reserved)$/);
				if (suffix?.[1]) names.add(suffix[1]);
			}
		} while (cursor !== '0');
		return [...names].sort();
	}

	/**
	 * Blocks on a bounded notification stream, leaving durable jobs and atomic claims
	 * in their existing structures. Capture the cursor before checking eligibility so
	 * dispatch between the check and XREAD cannot be missed. Stream reads broadcast
	 * to all slots, including wildcard consumers discovering a newly created queue.
	 * Delayed jobs and expired leases bound the wait even without a new dispatch.
	 */
	async waitForWork(selection: queue.QueueSelection, options: queue.QueueWaitOptions = {}): Promise<void> {
		try {
			await this.#waitForWork(selection, options);
		} catch (error) {
			if (!options.signal?.aborted) throw error;
		}
	}

	/** Resolves readiness and scheduling before opening an isolated blocking socket. */
	async #waitForWork(selection: queue.QueueSelection, options: queue.QueueWaitOptions): Promise<void> {
		if (options.signal?.aborted) return;
		const timeout = options.timeoutMs ?? 30000;
		if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Queue wait timeout must be positive.');
		const wakeKey = this.#key('wake');
		const latest = await this.#command<[string, string[]][]>(['XREVRANGE', wakeKey, '+', '-', 'COUNT', 1]);
		const cursor = latest[0]?.[0] ?? '0-0';
		const excluded = new Set(selection.excludeQueues ?? []);
		const names = [...new Set(selection.queues === '*' ? await this.queueNames() : selection.queues ?? ['default'])].filter(name => !excluded.has(name));
		const keys = names.flatMap(name => [this.#readyKey(name), this.#delayedKey(name), this.#reservedKey(name)]);
		const delay = await this.#command<number>(['EVAL', scripts.waitDeadline, keys.length, ...keys]);
		const wakeAt = performance.now() + (delay < 0 ? timeout : Math.min(timeout, delay));
		if (delay === 0 || options.signal?.aborted) return;

		// A dedicated socket prevents this blocking command from delaying pushes or lease renewals.
		const client = createClient({ ...redisClientOptions(this.#options), name: `${this.#options.keyPrefix}:wait` });
		client.on('error', (): void => {});
		this.#blockingClients.add(client);
		/** Interrupts only this wait's socket; the shared command connection remains available. */
		const cancel = (): void => { if (client.isOpen) client.destroy(); };
		options.signal?.addEventListener('abort', cancel, { once: true });
		try {
			if (options.signal?.aborted) return;
			await client.connect();
			const remaining = wakeAt - performance.now();
			if (remaining <= 0 || options.signal?.aborted) return;
			await client.sendCommand(['XREAD', 'BLOCK', String(Math.max(1, Math.ceil(remaining))), 'COUNT', '1', 'STREAMS', wakeKey, cursor]);
		} catch (error) {
			if (!options.signal?.aborted) throw error;
		} finally {
			options.signal?.removeEventListener('abort', cancel);
			this.#blockingClients.delete(client);
			cancel();
		}
	}

	/** Scans active Redis payloads during quiesced maintenance; includes delayed, reserved and chained jobs. */
	async hasPendingJobs(jobPrefix: string, except: readonly string[] = []): Promise<boolean> {
		let cursor = '0';
		do {
			const result = await this.#command<[string, string[]]>(['HSCAN', this.#jobsKey(), cursor, 'COUNT', 100]);
			cursor = String(result[0]);
			for (let index = 1; index < result[1].length; index += 2) {
				const record = JSON.parse(result[1][index]) as RedisQueuedJobRecord;
				if (jobEnvelopeHasPrefix(record.payload, jobPrefix, except)) return true;
			}
		} while (cursor !== '0');
		return false;
	}

	/**
	 * Claims the next available job from a Redis queue.
	 *
	 * @param queue - Named queue/channel to claim from.
	 * @param options - Claim controls such as retry expiry.
	 * @returns Claimed queue job, or null when no job is ready.
	 */
	async pop(queue: string, options: queue.QueueDriverPopOptions): Promise<queue.QueueJob | null> {
		const token = randomUUID();
		const raw = await this.#command<[id: string, record: string, attempts: number] | null>([
			'EVAL',
			scripts.claim,
			5,
			this.#readyKey(queue),
			this.#delayedKey(queue),
			this.#reservedKey(queue),
			this.#jobsKey(),
			this.#claimsKey(),
			token,
			positiveLease(options.retryAfterSeconds),
		]);

		if (raw === null) return null;
		if (!Array.isArray(raw) || typeof raw[0] !== 'string' || typeof raw[1] !== 'string' || !Number.isSafeInteger(raw[2])) {
			throw new Error('Redis queue pop returned an invalid payload.');
		}

		const [id, stored, attempts] = raw;
		const record = parseRedisJobRecord(stored);
		const job = { id, queue: record.queue, attempts, payload: record.payload };
		this.#leases.set(job, { id, queue: record.queue, token });
		return job;
	}

	/**
	 * Renews the Redis reservation for the current queue attempt.
	 *
	 * @param job - The exact job object returned by the claim.
	 * @param retryAfterSeconds - Number of seconds before the renewed reservation expires.
	 * @returns True when the current attempt still owns the job.
	 */
	async touch(job: queue.QueueJob, retryAfterSeconds: number): Promise<boolean> {
		const lease = this.#leases.get(job);
		if (!lease) return false;
		const renewed = await this.#command<number>([
			'EVAL',
			scripts.touch,
			2,
			this.#claimsKey(),
			this.#reservedKey(lease.queue),
			lease.id,
			lease.token,
			positiveLease(retryAfterSeconds),
		]);

		return Number(renewed) === 1;
	}

	/**
	 * Releases a failed attempt for another try after a delay.
	 *
	 * @param job - Claimed queue job to release.
	 * @param delaySeconds - Number of seconds before the job can be claimed again.
	 * @returns True when the current attempt owned and released the job.
	 */
	async release(job: queue.QueueJob, delaySeconds: number): Promise<boolean> {
		return await this.#reschedule(job, 0, delaySeconds);
	}

	/**
	 * Defers a claimed job without consuming one of its retry attempts.
	 *
	 * @param job - Claimed queue job to defer.
	 * @param delaySeconds - Number of seconds before the job can be claimed again.
	 * @returns True when the current attempt owned and deferred the job.
	 */
	async defer(job: queue.QueueJob, delaySeconds: number): Promise<boolean> {
		return await this.#reschedule(job, 1, delaySeconds);
	}

	/** Stages a result and an optional bounded side effect for after this lease commits successfully. */
	retainResult(job: queue.QueueJob<unknown>, result: unknown, ttlMs: number, afterCommit?: () => void | Promise<void>): void {
		const lease = this.#leases.get(job);
		if (!lease) throw new Error('A Redis job result requires the original reservation.');
		const json = JSON.stringify(result);
		if (json === undefined || Buffer.byteLength(json) > 256 * 1024 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
			throw new Error('A Redis job result requires bounded JSON and a positive lifetime.');
		}
		lease.result = { json, ttlMs, afterCommit };
	}

	/** Reads pending work or its retained result. The caller owns access policy for the envelope. */
	async inspect(id: queue.QueueJobId): Promise<RedisJobSnapshot | null> {
		const snapshot = await this.#command<[status: 'queued' | 'succeeded', raw: string] | null>([
			'EVAL', scripts.inspect, 2, this.#resultKey(String(id)), this.#jobsKey(), String(id),
		]);
		if (!snapshot) return null;
		const [status, raw] = snapshot;
		if (status === 'queued') return { status, payload: parseRedisJobRecord(raw).payload };
		const [job, result] = JSON.parse(raw) as [RedisQueuedJobRecord, unknown];
		return { status, payload: job.payload, result };
	}

	/**
	 * Deletes a completed job from Redis.
	 *
	 * @param job - Claimed queue job to delete.
	 * @returns True when the current attempt owned and deleted the job.
	 */
	async delete(job: queue.QueueJob): Promise<boolean> {
		return (await this.#settle(job, '')) === 1;
	}

	/** Completes the owned parent and publishes its ready successor on the same queue. */
	async completeWithSuccessor(job: queue.QueueJob, successor: queue.QueueDriverPushInput): Promise<string | null> {
		const id = await this.#settle(job, '', successor);
		return typeof id === 'string' ? id : null;
	}

	/**
	 * Removes a job no worker has reserved, such as a delayed one.
	 *
	 * @param id - Queue job id.
	 * @param finish - Retry-safe completion of saved history and owner cleanup.
	 * @returns True when the waiting job was removed.
	 */
	async cancel(id: queue.QueueJobId, finish?: (reference?: SavedRunReference) => Promise<void>): Promise<boolean> {
		const key = String(id);
		const receipts = this.#key('cancelled-runs');
		const raw = await this.#command<string | null>(['HGET', this.#jobsKey(), key]);
		if (!raw) {
			if (!finish) return false;
			const receipt = await this.#command<string | null>(['HGET', receipts, key]);
			if (!receipt) return false;
			await finish(parseCancellationReceipt(receipt));
			await this.#command(['HDEL', receipts, key]);
			return true;
		}
		const { queue: name, payload } = parseRedisJobRecord(raw);
		const reference = finish && savedRunReference(payload);
		if (finish && reference) {
			const receipt = await this.#command<string | null>([
				'EVAL', scripts.cancelRecorded, 6, this.#jobsKey(), this.#reservedKey(name), this.#delayedKey(name),
				this.#readyKey(name), this.#claimsKey(), receipts, key, raw, JSON.stringify(reference),
			]);
			if (!receipt) return false;
			await finish(parseCancellationReceipt(receipt));
			await this.#command(['HDEL', receipts, key]);
			return true;
		}
		const cancelled = await this.#command<number>([
			'EVAL', scripts.cancel, 5, this.#jobsKey(), this.#reservedKey(name), this.#delayedKey(name),
			this.#readyKey(name), this.#claimsKey(), key,
		]);
		if (Number(cancelled) === 1) await finish?.();
		return Number(cancelled) === 1;
	}

	/**
	 * Records a terminal failed job and removes it from the active Redis queue.
	 *
	 * @param job - Claimed queue job that exhausted retries.
	 * @param error - Handler error that caused the terminal failure.
	 * @returns True when the current attempt owned and failed the job.
	 */
	async fail(job: queue.QueueJob, error: unknown): Promise<boolean> {
		const lease = this.#leases.get(job);
		if (!lease) return false;
		const raw = await this.#command<string | null>(['HGET', this.#jobsKey(), lease.id]);
		if (!raw) return false;
		const { payload } = parseRedisJobRecord(raw);
		return (await this.#settle(job, JSON.stringify({
			id: lease.id,
			connection: this.name,
			queue: lease.queue,
			payload,
			exception: unknownErrorMessage(error),
			failedAt: new Date().toISOString(),
		}))) === 1;
	}

	/**
	 * Returns recent terminal failures stored by the Redis driver.
	 *
	 * @param limit - Maximum number of recent failed jobs to return.
	 * @returns Recent failed jobs ordered from newest to oldest.
	 */
	async failedJobs(limit = 100): Promise<queue.QueueFailedJob[]> {
		const raw = await this.#command<string[]>([
			'LRANGE',
			this.#failedKey(),
			0,
			normalizeFailureLimit(limit) - 1,
		]);

		return raw.map(parseRedisFailedJobRecord);
	}

	/**
	 * Returns one terminal failure from the Redis failed-job list.
	 *
	 * Failed-job replay is an administrative operation, so an exact lookup may
	 * scan the retained failure list without affecting normal worker hot paths.
	 *
	 * @param id - Redis queue job identifier stored on the failed record.
	 * @returns Persisted failed job, or null when it does not exist.
	 */
	async failedJob(id: queue.QueueJobId): Promise<queue.QueueFailedJob | null> {
		const raw = await this.#command<string[]>([
			'LRANGE',
			this.#failedKey(),
			0,
			-1,
		]);

		for (const value of raw) {
			const failure = parseRedisFailedJobRecord(value);

			if (String(failure.id) === String(id)) return failure;
		}

		return null;
	}

	/**
	 * Closes the underlying Redis socket.
	 *
	 * @returns Promise that settles after the Redis client has closed.
	 */
	async close(): Promise<void> {
		for (const client of this.#blockingClients) { if (client.isOpen) client.destroy(); }
		this.#blockingClients.clear();
		if (!this.#client.isOpen) return;

		await this.#client.close();
	}

	/** Applies a terminal transition and signals observers only after Redis acknowledges it. */
	async #settle(job: queue.QueueJob, failure: string, successor?: queue.QueueDriverPushInput): Promise<number | string> {
		const lease = this.#leases.get(job);
		if (!lease) return 0;
		const result = failure === '' ? lease.result : undefined;
		const keys = [this.#claimsKey(), this.#reservedKey(lease.queue), this.#jobsKey(),
			this.#failedKey(), this.#resultKey(lease.id), this.#key('results'),
		];
		const args = [lease.id, lease.token, failure, result?.json ?? '', result?.ttlMs ?? 0];
		if (successor) {
			if (successor.queue !== lease.queue || successor.delaySeconds !== 0) {
				throw new Error('A Redis successor must be ready on the parent queue.');
			}
			keys.push(this.#idKey(), this.#readyKey(lease.queue), this.#key('wake'));
			args.push(JSON.stringify(redisJobRecord(successor)), lease.queue);
		}
		const applied = await this.#command<number | string>(['EVAL', scripts.settle, keys.length, ...keys, ...args]);
		if (successor ? typeof applied !== 'string' : applied !== 1) return 0;
		this.#leases.delete(job);
		try { await result?.afterCommit?.(); }
		catch { /* The observer owns its errors. The job and result have already committed. */ }
		return applied;
	}

	/**
	 * Reschedules a claimed job for a future attempt.
	 *
	 * @param job - Claimed queue job to reschedule.
	 * @param credit - Number of attempts to refund.
	 * @param delaySeconds - Seconds before the job becomes available.
	 * @returns True when the current attempt owned and rescheduled the job.
	 */
	async #reschedule(job: queue.QueueJob, credit: 0 | 1, delaySeconds: number): Promise<boolean> {
		const lease = this.#leases.get(job);
		if (!lease) return false;
		if (!Number.isFinite(delaySeconds) || delaySeconds < 0) throw new Error('Redis queue delay must be finite and non-negative.');
		const rescheduled = await this.#command<number>([
			'EVAL',
			scripts.release,
			4,
			this.#claimsKey(),
			this.#reservedKey(lease.queue),
			this.#delayedKey(lease.queue),
			this.#key('wake'),
			lease.id,
			lease.token,
			delaySeconds,
			credit,
			lease.queue,
		]);

		if (Number(rescheduled) === 1) this.#leases.delete(job);
		return Number(rescheduled) === 1;
	}

	/**
	 * Sends a Redis command through the shared client connection.
	 *
	 * @param args - Redis command name and arguments.
	 * @returns Parsed command reply from Redis.
	 */
	async #command<T>(args: RedisCommandArgument[]): Promise<T> {
		const client = await this.#connect();
		const command = args.map(arg => String(arg)) as RedisArgument[];

		return await client.sendCommand<T>(command);
	}

	/**
	 * Opens the Redis client connection on first use.
	 *
	 * @returns Connected Redis client.
	 */
	async #connect(): Promise<RedisClientType> {
		if (this.#connecting) return await this.#connecting;
		if (this.#client.isReady) return this.#client;

		this.#connecting = this.#client.connect().finally((): void => {
			this.#connecting = null;
		});

		return await this.#connecting;
	}

	/**
	 * Returns the Redis key used for queue id generation.
	 *
	 * @returns Redis id key.
	 */
	#idKey(): string {
		return this.#key('ids');
	}

	/**
	 * Returns the Redis key used for job payload storage.
	 *
	 * @returns Redis jobs hash key.
	 */
	#jobsKey(): string {
		return this.#key('jobs');
	}

	/** Owns mutable reservation state independently of the original job JSON. */
	#claimsKey(): string {
		return this.#key('claims');
	}

	/** Addresses one expiring completion receipt. */
	#resultKey(id: string): string {
		return this.#key('result', id);
	}

	/**
	 * Returns the Redis key used for failed job storage.
	 *
	 * @returns Redis failed jobs list key.
	 */
	#failedKey(): string {
		return this.#key('failed');
	}

	/**
	 * Returns the Redis ready list key for a queue.
	 *
	 * @param queue - Named queue/channel.
	 * @returns Redis ready list key.
	 */
	#readyKey(queue: string): string {
		return this.#key('queues', queue, 'ready');
	}

	/**
	 * Returns the Redis delayed sorted-set key for a queue.
	 *
	 * @param queue - Named queue/channel.
	 * @returns Redis delayed sorted-set key.
	 */
	#delayedKey(queue: string): string {
		return this.#key('queues', queue, 'delayed');
	}

	/**
	 * Returns the Redis reserved sorted-set key for a queue.
	 *
	 * @param queue - Named queue/channel.
	 * @returns Redis reserved sorted-set key.
	 */
	#reservedKey(queue: string): string {
		return this.#key('queues', queue, 'reserved');
	}

	/**
	 * Builds a Redis key with the configured queue prefix.
	 *
	 * @param parts - Key suffix parts.
	 * @returns Redis key.
	 */
	#key(...parts: string[]): string {
		return [this.#options.keyPrefix, ...parts].join(':');
	}
}

/**
 * Resolves Redis driver options from explicit options and environment variables.
 *
 * @param options - Explicit Redis queue driver options.
 * @returns Normalized Redis driver options.
 */
function resolveRedisOptions(options: queue.RedisQueueDriverOptions): ResolvedRedisQueueDriverOptions {
	const url = options.url || process.env.QUEUE_REDIS_URL || process.env.REDIS_URL;
	const parsed = url ? new URL(url) : null;
	const database = options.database
		?? numberFromEnv('QUEUE_REDIS_DB')
		?? databaseFromUrl(parsed);

	return {
		...options,
		url: url ?? options.url,
		host: options.host || parsed?.hostname || process.env.QUEUE_REDIS_HOST || '127.0.0.1',
		port: options.port || portFromUrl(parsed) || numberFromEnv('QUEUE_REDIS_PORT') || 6379,
		username: options.username || usernameFromUrl(parsed) || process.env.QUEUE_REDIS_USERNAME,
		password: options.password || passwordFromUrl(parsed) || process.env.QUEUE_REDIS_PASSWORD,
		database,
		keyPrefix: options.keyPrefix || process.env.QUEUE_REDIS_PREFIX || 'platform:queue',
		connectionTimeoutMs: options.connectionTimeoutMs || numberFromEnv('QUEUE_REDIS_TIMEOUT_MS') || 1000,
	};
}

/**
 * Converts queue Redis options into the official Redis client options.
 *
 * @param options - Normalized queue Redis options.
 * @returns Redis client configuration.
 */
function redisClientOptions(options: ResolvedRedisQueueDriverOptions): RedisClientOptions {
	const base: RedisClientOptions = {
		database: options.database,
		disableOfflineQueue: true,
		username: options.username,
		password: options.password,
	};

	if (options.url) {
		return {
			...base,
			url: options.url,
			socket: {
				connectTimeout: options.connectionTimeoutMs,
				reconnectStrategy: false,
			},
		};
	}

	return {
		...base,
		socket: {
			host: options.host,
			port: options.port,
			connectTimeout: options.connectionTimeoutMs,
			reconnectStrategy: false,
		},
	};
}

/** Builds the same stored record for dispatch and for a successor admitted at settlement. */
function redisJobRecord<TData>(job: queue.QueueDriverPushInput<TData>): RedisQueuedJobRecord<TData> {
	const availableAt = job.createdAt + job.delaySeconds;
	if (!Number.isFinite(job.delaySeconds) || job.delaySeconds < 0 || !Number.isFinite(availableAt)) {
		throw new Error('Redis queue dispatch requires a finite schedule and non-negative delay.');
	}
	return { queue: job.queue, attempts: 0, payload: job.payload, availableAt, reservedAt: null, createdAt: job.createdAt };
}

/**
 * Parses a Redis job record from stored JSON.
 *
 * @param value - Raw Redis job record JSON.
 * @returns Parsed Redis job record.
 */
function parseRedisJobRecord(value: string): RedisQueuedJobRecord {
	const record = JSON.parse(value) as RedisQueuedJobRecord;

	if (!record || typeof record !== 'object' || !record.payload) {
		throw new Error('Redis queue job record is invalid.');
	}

	return record;
}

/**
 * Parses one failed Redis queue record into the shared driver contract.
 *
 * @param value - Raw failed-job JSON stored in the Redis list.
 * @returns Parsed failed queue job.
 */
function parseRedisFailedJobRecord(value: string): queue.QueueFailedJob {
	const record = JSON.parse(value) as RedisFailedJobRecord;

	if (
		!record
		|| typeof record !== 'object'
		|| typeof record.id !== 'string'
		|| typeof record.connection !== 'string'
		|| typeof record.queue !== 'string'
		|| !record.payload
		|| typeof record.exception !== 'string'
		|| typeof record.failedAt !== 'string'
	) {
		throw new Error('Redis failed queue job record is invalid.');
	}

	return record;
}

/**
 * Normalizes the number of Redis failures returned to development tooling.
 *
 * @param limit - Requested maximum failure count.
 * @returns Positive bounded failure count.
 */
function normalizeFailureLimit(limit: number): number {
	if (!Number.isFinite(limit) || limit <= 0) return 100;

	return Math.min(500, Math.max(1, Math.trunc(limit)));
}

/**
 * Reads a numeric environment variable.
 *
 * @param name - Environment variable name.
 * @returns Parsed number or undefined.
 */
function numberFromEnv(name: string): number | undefined {
	const value = process.env[name];

	if (!value) return undefined;

	const parsed = Number(value);

	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Reads the Redis database index from a URL path.
 *
 * @param url - Parsed Redis URL.
 * @returns Database index or undefined.
 */
function databaseFromUrl(url: URL | null): number | undefined {
	if (!url) return undefined;

	const path = url.pathname.replace('/', '');

	if (!path) return undefined;

	const database = Number(path);

	return Number.isFinite(database) ? database : undefined;
}

/**
 * Reads the Redis port from a URL.
 *
 * @param url - Parsed Redis URL.
 * @returns Port number or undefined.
 */
function portFromUrl(url: URL | null): number | undefined {
	if (!url || !url.port) return undefined;

	const port = Number(url.port);

	return Number.isFinite(port) ? port : undefined;
}

/**
 * Reads a decoded Redis username from a URL.
 *
 * @param url - Parsed Redis URL.
 * @returns Username or undefined.
 */
function usernameFromUrl(url: URL | null): string | undefined {
	return url?.username ? decodeURIComponent(url.username) : undefined;
}

/**
 * Reads a decoded Redis password from a URL.
 *
 * @param url - Parsed Redis URL.
 * @returns Password or undefined.
 */
function passwordFromUrl(url: URL | null): string | undefined {
	return url?.password ? decodeURIComponent(url.password) : undefined;
}

/** Rejects deadlines that cannot represent a leased attempt. */
function positiveLease(seconds: number): number {
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Redis queue lease duration must be positive.');
	return seconds;
}
