import { ActiveRecord, type Database } from '../db';
import { isQueueableJobClass, queueableJobName, type Queue, type QueueLifecycleEvent } from '../queue';
import { SCHEDULED_OCCURRENCE_ORIGIN } from './constants';
import type * as scheduler from './contracts';
import { ScheduledEvent } from './ScheduledEvent';
import { ScheduledJob } from './ScheduledJob';
import { ScheduledOccurrence } from './ScheduledOccurrence';
import { ScheduledOccurrenceRecorder, errorDetails } from './ScheduledOccurrenceRecorder';

/** First wait before trying again to queue a schedule's next run. */
const FIRST_RETRY_MS = 5_000;
/** Longest wait between tries. */
const MAX_RETRY_MS = 300_000;
/** A claimed row this old with no queue job was abandoned by the process that claimed it. */
const UNQUEUED_CLAIM_MS = 60_000;
/** Occurrence states whose queue job has not been claimed yet, so it can still be cancelled. */
const WAITING = ['claimed', 'queued'] as const;

/**
 * Keeps declared schedules as delayed queue jobs. Workers keep upcoming runs at
 * startup and each claimed run queues its successor. A unique occurrence row
 * coordinates these actions with independent scheduler invocations.
 */
export class Scheduler {
	readonly #events: ScheduledEvent[] = [];
	readonly #owners = new Map<ScheduledEvent, { owner: string; run: scheduler.ScheduleRunner }>();
	readonly #groups = new Set<string>();
	readonly #unsubscribeQueueEvents: () => void;
	#keeping = false;
	/** Schedules whose next run could not be queued, with the timer that tries again and its delay. */
	readonly #retries = new Map<ScheduledEvent, { timer: ReturnType<typeof setTimeout>; delay: number }>();

	/**
	 * Creates a scheduler and follows queue lifecycle events of scheduled runs.
	 *
	 * @param database - Application database containing occurrence history.
	 * @param queue - Queue that runs scheduled jobs.
	 * @param log - Reports a schedule whose next run could not be queued.
	 */
	constructor(
		private readonly database: Database,
		private readonly queue: Queue,
		private readonly log: (message: string, error: unknown) => void = (message, error) => console.error(message, error),
	) {
		const recorder = new ScheduledOccurrenceRecorder(database);

		this.#unsubscribeQueueEvents = queue.events.subscribe(async event => {
			await recorder.record(event);
			await this.#queueAfterRun(event);
		});
	}

	/**
	 * Declares a QueueableJob class or fresh-job factory.
	 *
	 * @param source - Zero-argument job class or parameterised factory.
	 * @returns Fluent scheduled job definition.
	 */
	job(source: scheduler.ScheduledJobSource): ScheduledJob {
		const event = new ScheduledJob(source);

		this.#events.push(event);
		if (this.#keeping) queueMicrotask(() => void this.#queueNext(event, new Date()));

		return event;
	}

	/**
	 * Atomically registers an owned schedule group. Declarations are synchronous and do not execute jobs.
	 * Names are prefixed with the owner unless already namespaced. Failed declarations register nothing.
	 */
	register(owner: string, configure: (schedule: scheduler.Schedule) => void, run: scheduler.ScheduleRunner = operation => operation()): scheduler.ScheduleRegistration {
		if (!/^[a-z][a-z0-9_]{0,39}$/.test(owner) || this.#groups.has(owner)) throw new Error(`Invalid or duplicate schedule owner "${owner}".`);
		const events: ScheduledEvent[] = [];
		const declaration = configure({
			/** Collects a declaration without attaching it to the running scheduler yet. */
			job: source => { const event = new ScheduledJob(source); events.push(event); return event; },
		}) as unknown;
		if (declaration && typeof (declaration as Promise<unknown>).then === 'function') throw new Error('Schedule declarations must be synchronous.');
		const names = new Set(this.definitions().map(definition => definition.name));
		const definitions = events.map(event => {
			const name = event.definition().name;
			if (!name.startsWith(`${owner}.`)) event.name(`${owner}.${name}`);
			const definition = { ...event.definition(), owner };
			if (names.has(definition.name)) throw new Error(`Duplicate scheduled event name "${definition.name}".`);
			names.add(definition.name);
			return definition;
		});
		this.#groups.add(owner);
		for (const event of events) { this.#events.push(event); this.#owners.set(event, { owner, run }); }
		if (this.#keeping) for (const event of events) void this.#queueNext(event, new Date());
		let closed = false;
		return { definitions, close: () => {
			if (closed) return;
			closed = true;
			for (const event of events) { this.#events.splice(this.#events.indexOf(event), 1); this.#owners.delete(event); }
			this.#groups.delete(owner);
		} };
	}

	/**
	 * Returns validated normalized definitions in registration order.
	 *
	 * @returns Registered scheduler definitions.
	 */
	definitions(): scheduler.ScheduledTaskDefinition[] {
		const definitions = this.#events.map(event => ({ ...event.definition(), ...(this.#owners.has(event) ? { owner: this.#owners.get(event)!.owner } : {}) }));
		const names = new Set<string>();

		for (const definition of definitions) {
			if (names.has(definition.name)) {
				throw new Error(`Duplicate scheduled event name "${definition.name}".`);
			}

			names.add(definition.name);
		}

		return definitions;
	}

	/**
	 * Keeps the next run of every schedule queued from now on, including schedules declared later.
	 * The queue calls this when it starts taking jobs in this process. Safe to call from any
	 * number of processes; it also replaces a run whose job was lost.
	 */
	async keep(): Promise<void> {
		this.#keeping = true;
		const now = new Date();
		for (const event of [...this.#events]) await this.#queueNext(event, now);
	}

	/** Queues the next declared occurrences once and reports errors to the calling scheduler process. */
	async keepOnce(): Promise<void> {
		const now = new Date();
		for (const event of [...this.#events]) await this.#queueNext(event, now, true, false);
	}

	/**
	 * Queues one run of a schedule now, beside its regular runs.
	 *
	 * @param name - Declared schedule name.
	 * @returns The occurrence that tracks the run.
	 */
	async runNow(name: string): Promise<ScheduledOccurrence> {
		const event = this.#events.find(item => item.definition().name === name);
		if (!event) throw new Error(`There is no schedule named "${name}".`);
		// Runs are keyed by schedule and second; a run queued this second already takes the next free one.
		const second = Math.floor(Date.now() / 1000) * 1000;
		for (let offset = 0; offset < 60; offset++) {
			const occurrence = await this.#claim(event, new Date(second + offset * 1000));
			if (!occurrence) continue;
			await this.#dispatch(event as ScheduledJob, occurrence, 0);
			return occurrence;
		}
		throw new Error(`"${name}" has a run queued for every second of the next minute.`);
	}

	/**
	 * Cancels scheduled runs that are still waiting, so an app can be turned off or upgraded
	 * without its next run counting as outstanding work. Their rows are removed, since they
	 * never ran; a run already started is left alone.
	 *
	 * @param jobPrefix - Job name prefix, such as `billing.` for one app's jobs.
	 * @param except - Job names whose waiting runs stay queued.
	 * @returns How many runs were cancelled.
	 */
	async cancelWaiting(jobPrefix: string, except: readonly string[] = []): Promise<number> {
		if (!jobPrefix.trim()) throw new Error('A non-empty job prefix is required.');
		return ActiveRecord.withDb(this.database.knex, async () => {
			if (!(await this.database.knex.schema.hasTable(ScheduledOccurrence.table))) return 0;
			const waiting = await ScheduledOccurrence.query().whereIn('status', [...WAITING]).where('jobName', 'like', `${jobPrefix.replace(/[\\%_]/g, '\\$&')}%`).all();
			let cancelled = 0;
			for (const occurrence of waiting) {
				if (except.includes(occurrence.jobName ?? '')) continue;
				/** Deletes the occurrence in the database scope used by its queue cancellation. */
				const removeOccurrence = async (): Promise<void> => {
					await occurrence.delete(ActiveRecord.getScopedDb());
				};
				if (occurrence.queueJobId) {
					if (!(await this.queue.cancel(occurrence.queueJobId, removeOccurrence))) continue;
				} else {
					await removeOccurrence();
				}
				cancelled++;
			}
			return cancelled;
		});
	}

	/**
	 * Queues the next run of every declared schedule whose job name starts with a prefix,
	 * such as after an app change that cancelled its waiting runs was refused. It runs outside
	 * the owners' lifecycle gates, which are closed while an app changes.
	 *
	 * @param jobPrefix - Job name prefix, such as `billing.`.
	 */
	async queueNextRuns(jobPrefix: string): Promise<void> {
		const now = new Date();
		for (const event of [...this.#events]) {
			const definition = event.definition();
			// A factory schedule's job name is known only once a run is created, so its owner's name prefix also counts.
			if (definition.name.startsWith(jobPrefix) || definition.jobName?.startsWith(jobPrefix)) await this.#queueNext(event, now, false);
		}
	}

	/**
	 * Stops following queue lifecycle events.
	 */
	close(): void {
		this.#unsubscribeQueueEvents();
		for (const { timer } of this.#retries.values()) clearTimeout(timer);
		this.#retries.clear();
	}

	/** As a scheduled run starts, queues the next one, unless its schedule is no longer declared. */
	async #queueAfterRun(event: QueueLifecycleEvent): Promise<void> {
		if (event.action !== 'claimed' || event.origin?.type !== SCHEDULED_OCCURRENCE_ORIGIN) return;
		const occurrence = await ActiveRecord.withDb(this.database.knex, () => ScheduledOccurrence.findByPk(event.origin?.id));
		const scheduled = this.#events.find(item => item.definition().name === occurrence?.name);
		if (!occurrence?.scheduledFor || !scheduled) return;
		// A late run (the app was down) is followed by the next one from now, not by every missed one.
		await this.#queueNext(scheduled, new Date(Math.max(occurrence.scheduledFor.getTime(), Date.now())));
	}

	/**
	 * Queues a schedule's first run after an instant, unless another process already has. When it
	 * cannot (the database or queue is briefly away, or the app is mid-change), it tries again
	 * from 5 seconds up to every 5 minutes while this process keeps schedules, since otherwise
	 * nothing would queue the schedule again until a restart.
	 */
	async #queueNext(event: ScheduledEvent, after: Date, gated = true, retryOnFailure = true): Promise<void> {
		const owner = gated ? this.#owners.get(event) : undefined;
		const queue = async (): Promise<void> => {
			if (!this.#events.includes(event)) return;
			const due = event.nextAfter(after);
			const occurrence = await this.#claim(event, due) ?? await this.#reclaimUnqueued(event, due);
			if (occurrence) await this.#dispatch(event as ScheduledJob, occurrence, Math.max(0, Math.ceil((due.getTime() - Date.now()) / 1000)));
		};
		try {
			await (owner ? owner.run(queue) : queue());
			const retry = this.#retries.get(event);
			if (retry) { clearTimeout(retry.timer); this.#retries.delete(event); }
		} catch (error) {
			if (!retryOnFailure) throw error;
			this.log(`The next run of "${event.definition().name}" could not be queued`, error);
			this.#retryLater(event);
		}
	}

	/** Tries a schedule again later, backing off, while this process keeps schedules and it is still declared. */
	#retryLater(event: ScheduledEvent): void {
		if (!this.#keeping || !this.#events.includes(event)) return;
		const previous = this.#retries.get(event);
		if (previous) clearTimeout(previous.timer);
		const delay = previous ? Math.min(previous.delay * 2, MAX_RETRY_MS) : FIRST_RETRY_MS;
		const timer = setTimeout(() => void this.#queueNext(event, new Date()), delay);
		timer.unref?.();
		this.#retries.set(event, { timer, delay });
	}

	/** Claims one occurrence row; null when another process claimed it first. */
	#claim(event: ScheduledEvent, scheduledFor: Date): Promise<ScheduledOccurrence | null> {
		const definition = event.definition();
		return ActiveRecord.withDb(this.database.knex, () => ScheduledOccurrence.claim({ name: definition.name, kind: definition.kind, scheduledFor, jobName: definition.jobName, timing: definition.timing }));
	}

	/**
	 * Takes over a due minute whose row never reached the queue: its dispatch failed, or the process
	 * that claimed it stopped before dispatching. The failed row is replaced, so the error stays in the
	 * log but the schedule keeps running. A dispatched run always records its queue job id, so a row
	 * without one never reached the queue; one claimed under a minute ago may still be dispatching.
	 */
	async #reclaimUnqueued(event: ScheduledEvent, scheduledFor: Date): Promise<ScheduledOccurrence | null> {
		const stale = await ActiveRecord.withDb(this.database.knex, async () => {
			const existing = await ScheduledOccurrence.where({ name: event.definition().name, scheduledFor }).first();
			if (!existing || existing.queueJobId) return false;
			const abandoned = existing.status === 'failed' || (existing.status === 'claimed' && Date.now() - (existing.claimedAt?.getTime() ?? 0) > UNQUEUED_CLAIM_MS);
			if (!abandoned) return false;
			return (await ScheduledOccurrence.where('id', existing.id).whereNull('queueJobId').delete()) === 1;
		});
		return stale ? this.#claim(event, scheduledFor) : null;
	}

	/** Creates and dispatches the run's job, delayed until it is due; a failure is kept on the occurrence. */
	async #dispatch(event: ScheduledJob, occurrence: ScheduledOccurrence, delaySeconds: number): Promise<void> {
		const job = await ActiveRecord.withDb(this.database.knex, async () => {
			try {
				const job = event.createJob();
				const Job = job.constructor;
				occurrence.jobName = isQueueableJobClass(Job) ? queueableJobName(Job) : Job.name;
				await occurrence.save();
				return job;
			} catch (error) {
				occurrence.status = 'failed';
				occurrence.lastError = errorDetails(error);
				occurrence.finishedAt = new Date();
				await occurrence.save();
				throw error;
			}
		});
		let queueJobId: string;
		try {
			queueJobId = String(await this.queue.dispatch(job, { delaySeconds, queue: event.queueName, origin: { type: SCHEDULED_OCCURRENCE_ORIGIN, id: occurrence.id as string } }));
		} catch (error) {
			await ActiveRecord.withDb(this.database.knex, async () => {
				occurrence.status = 'failed';
				occurrence.lastError = errorDetails(error);
				occurrence.finishedAt = new Date();
				await occurrence.save();
			});
			throw error;
		}
		// The queue holds the job now. Record it here too, not only through the queue's events, so a
		// row without a queue job always means its job never reached the queue.
		try { await this.database.knex(ScheduledOccurrence.table).where({ id: occurrence.id }).whereNull('queue_job_id').update({ queue_job_id: queueJobId }); }
		catch (error) { this.log(`The queued run of "${occurrence.name}" could not be linked to its job ${queueJobId}`, error); }
	}
}
