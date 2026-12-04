import { describe, expect, it } from 'vitest';

import type { Database } from '../../db';
import {
	Queue,
	QueueableJob,
	type QueueDriver,
	type QueueDriverPopOptions,
	type QueueJob,
	type QueueJobId,
} from '../../queue';
import { Scheduler } from '..';

/**
 * Serializable no-op job used to inspect scheduler definitions.
 */
class DefinitionJob extends QueueableJob {
	/**
	 * Creates a no-op job with an empty persisted payload.
	 */
	constructor() {
		super({});
	}

	/**
	 * Completes the no-op job.
	 */
	async handle(): Promise<void> {}
}

/**
 * Minimal queue driver used by scheduler definition tests.
 */
class NullQueueDriver implements QueueDriver {
	readonly name = 'null';

	/**
	 * Accepts a test job without persisting it.
	 *
	 * @returns Constant test job id.
	 */
	async push(): Promise<QueueJobId> {
		return 1;
	}

	/**
	 * Returns no available jobs.
	 *
	 * @returns Null because this driver never stores work.
	 */
	async pop(
		_queue: string,
		_options: QueueDriverPopOptions,
	): Promise<QueueJob | null> {
		return null;
	}

	/**
	 * Confirms a no-op lease.
	 *
	 * @returns True for the definition-only driver.
	 */
	async touch(): Promise<boolean> {
		return true;
	}

	/**
	 * Completes a no-op delete.
	 *
	 * @returns True for the definition-only driver.
	 */
	async delete(): Promise<boolean> {
		return true;
	}

	/**
	 * Completes a no-op release.
	 *
	 * @returns True for the definition-only driver.
	 */
	async release(): Promise<boolean> {
		return true;
	}

	/**
	 * Completes a no-op deferral.
	 *
	 * @returns True for the definition-only driver.
	 */
	async defer(): Promise<boolean> {
		return true;
	}

	/**
	 * Completes a no-op terminal failure.
	 *
	 * @returns True for the definition-only driver.
	 */
	async fail(): Promise<boolean> {
		return true;
	}
}

/**
 * Creates a scheduler whose database is not used by definition-only tests.
 *
 * @returns Scheduler with a no-op queue driver.
 */
function definitionScheduler(): Scheduler {
	const queue = new Queue({} as Database, {
		driver: new NullQueueDriver(),
	});

	return new Scheduler({} as Database, queue);
}

/** Reads the next due minute after an ISO instant as an ISO string. */
function next(event: { nextAfter(after: Date): Date }, after: string): string {
	return event.nextAfter(new Date(after)).toISOString();
}

describe('Scheduler definitions', () => {
	it('runs hourly on UTC hour boundaries, independent of local daylight-saving changes', () => {
		const scheduler = definitionScheduler();
		const event = scheduler.job(DefinitionJob).hourly().timezone('Asia/Kolkata');
		expect(scheduler.definitions()[0].frequency).toEqual({ type: 'hourly' });
		expect(scheduler.definitions()[0].timing).toBe('Hourly');
		expect(next(event, '2026-03-29T00:00:00Z')).toBe('2026-03-29T01:00:00.000Z');
		expect(next(event, '2026-03-29T00:59:59Z')).toBe('2026-03-29T01:00:00.000Z');
		expect(next(event, '2026-10-25T00:30:00Z')).toBe('2026-10-25T01:00:00.000Z');
		event.everyMinute();
		expect(next(event, '2026-03-29T00:30:10Z')).toBe('2026-03-29T00:31:00.000Z');
		scheduler.close();
	});

	it('runs every N minutes on UTC minutes divisible by N', () => {
		const scheduler = definitionScheduler();
		const event = scheduler.job(DefinitionJob).everyMinutes(15).timezone('Asia/Kolkata');
		expect(scheduler.definitions()[0].frequency).toEqual({ type: 'minute', interval: 15 });
		expect(scheduler.definitions()[0].timing).toBe('Every 15 minutes');
		expect(event.everyMinutes(1).definition().timing).toBe('Every minute');
		event.everyMinutes(15);
		expect(next(event, '2026-03-29T00:00:00Z')).toBe('2026-03-29T00:15:00.000Z');
		expect(next(event, '2026-03-29T00:14:59Z')).toBe('2026-03-29T00:15:00.000Z');
		expect(next(event, '2026-03-29T23:50:00Z')).toBe('2026-03-30T00:00:00.000Z');
		expect(event.everyMinutes(1).definition().frequency).toEqual({ type: 'minute' });
		for (const minutes of [0, 7, 45, 60, 2.5]) expect(() => event.everyMinutes(minutes)).toThrow('divides 60');
		expect(() => next(event, 'invalid')).toThrow('valid');
		scheduler.close();
	});

	it('owns schedule groups, rejects duplicate declarations atomically and cleans up idempotently', () => {
		const scheduler = definitionScheduler();
		scheduler.job(DefinitionJob).name('host.daily').daily();
		const social = scheduler.register('social', schedule => { schedule.job(DefinitionJob).name('review').hourly(); });
		expect(social.definitions[0]).toMatchObject({ name: 'social.review', owner: 'social', frequency: { type: 'hourly' } });
		expect(() => scheduler.register('social', () => {})).toThrow('duplicate');
		expect(() => scheduler.register('broken', schedule => { schedule.job(DefinitionJob).name('same').hourly(); schedule.job(DefinitionJob).name('same').daily(); })).toThrow('Duplicate');
		expect(scheduler.definitions()).toHaveLength(2);
		social.close(); social.close();
		expect(scheduler.definitions().map(event => event.name)).toEqual(['host.daily']);
		scheduler.register('social', schedule => { schedule.job(DefinitionJob).hourly(); }).close();
		scheduler.close();
	});

	it('uses a QueueableJob class name as the optional schedule name', () => {
		const scheduler = definitionScheduler();
		scheduler.job(DefinitionJob).dailyAt('02:00').timezone('Europe/London');
		expect(scheduler.definitions()).toEqual([{
			name: 'DefinitionJob', kind: 'job', jobName: 'DefinitionJob',
			frequency: { type: 'daily', time: '02:00' }, timezone: 'Europe/London', timing: 'Daily at 02:00 Europe/London',
		}]);
		scheduler.close();
	});

	it('requires and accepts stable names for factories', () => {
		const unnamed = definitionScheduler();
		unnamed.job(() => new DefinitionJob()).daily();
		expect(() => unnamed.definitions()).toThrow('requires an explicit stable name');
		unnamed.close();
		const named = definitionScheduler();
		named.job(() => new DefinitionJob()).name('parameterised-job').daily();
		expect(named.definitions().map(definition => definition.name)).toEqual(['parameterised-job']);
		named.close();
	});

	it('rejects duplicate names and invalid timing configuration', () => {
		const scheduler = definitionScheduler();
		scheduler.job(DefinitionJob).daily();
		scheduler.job(() => new DefinitionJob()).name('DefinitionJob').dailyAt('01:00');
		expect(() => scheduler.definitions()).toThrow('Duplicate scheduled event name "DefinitionJob"');
		expect(() => definitionScheduler().job(DefinitionJob).dailyAt('2:00')).toThrow('Use HH:mm');
		expect(() => definitionScheduler().job(DefinitionJob).daily().timezone('Mars/Olympus')).toThrow('Use an IANA timezone name');
		scheduler.close();
	});

	it('finds the next daily time in the configured timezone, across daylight-saving changes', () => {
		const scheduler = definitionScheduler();
		const event = scheduler.job(DefinitionJob).dailyAt('02:00').timezone('Europe/London');
		expect(next(event, '2026-07-23T00:00:00Z')).toBe('2026-07-23T01:00:00.000Z');
		expect(next(event, '2026-07-23T01:00:00Z')).toBe('2026-07-24T01:00:00.000Z');
		expect(next(event, '2026-01-23T00:00:00Z')).toBe('2026-01-23T02:00:00.000Z');
		// Clocks go forward at 01:00 UTC on 29 March, so the next 02:00 is 01:00 UTC that day.
		expect(next(event, '2026-03-28T03:00:00Z')).toBe('2026-03-29T01:00:00.000Z');
		// 01:30 does not exist in London on 29 March, so the run moves to the next day.
		event.dailyAt('01:30');
		expect(next(event, '2026-03-28T03:00:00Z')).toBe('2026-03-30T00:30:00.000Z');
		event.dailyAt('05:45').timezone('Asia/Kathmandu');
		expect(next(event, '2025-12-31T23:59:30Z')).toBe('2026-01-01T00:00:00.000Z');
		expect(next(event, '2026-01-01T00:00:00Z')).toBe('2026-01-02T00:00:00.000Z');
		scheduler.close();
	});
});
