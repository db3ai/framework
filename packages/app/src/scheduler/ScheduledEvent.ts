import type * as scheduler from './contracts';
import { describeScheduleTiming, nextScheduledMinute, normalizeDailyTime, normalizeScheduleTimezone } from './scheduleTime';

/**
 * Fluent timing configuration shared by scheduled jobs.
 */
export abstract class ScheduledEvent {
	abstract readonly kind: scheduler.ScheduledTaskKind;
	protected configuredName: string | null = null;
	protected configuredFrequency: scheduler.ScheduleFrequency | null = null;
	protected configuredTimezone = 'UTC';

	/**
	 * Sets the stable identity used for deduplication and history.
	 *
	 * @param name - Stable non-empty schedule name.
	 * @returns This scheduled event.
	 */
	name(name: string): this {
		const normalized = name.trim();

		if (!normalized) {
			throw new Error('Scheduled event names cannot be empty.');
		}

		if (normalized.length > 255) {
			throw new Error('Scheduled event names cannot exceed 255 characters.');
		}

		this.configuredName = normalized;

		return this;
	}

	/** Schedules one occurrence for each evaluated UTC minute, independent of timezone. */
	everyMinute(): this {
		this.configuredFrequency = { type: 'minute' };
		return this;
	}

	/**
	 * Schedules one occurrence every N minutes, on UTC minutes divisible by N.
	 *
	 * @param minutes - Interval that divides 60, e.g. 5, 15 or 30.
	 * @returns This scheduled event.
	 */
	everyMinutes(minutes: number): this {
		if (!Number.isInteger(minutes) || minutes < 1 || minutes > 30 || 60 % minutes !== 0) {
			throw new Error('everyMinutes() needs an interval that divides 60, from 1 to 30.');
		}
		this.configuredFrequency = minutes === 1 ? { type: 'minute' } : { type: 'minute', interval: minutes };
		return this;
	}

	/** Schedules one occurrence at minute zero of each UTC hour, independent of timezone. */
	hourly(): this {
		this.configuredFrequency = { type: 'hourly' };
		return this;
	}

	/**
	 * Schedules this task every day at local midnight.
	 *
	 * @returns This scheduled event.
	 */
	daily(): this {
		return this.dailyAt('00:00');
	}

	/**
	 * Schedules this task every day at one local wall-clock time.
	 *
	 * @param time - Time in 24-hour HH:mm form.
	 * @returns This scheduled event.
	 */
	dailyAt(time: string): this {
		this.configuredFrequency = {
			type: 'daily',
			time: normalizeDailyTime(time),
		};

		return this;
	}

	/**
	 * Sets the IANA timezone used to interpret this event's local time.
	 *
	 * @param timezone - IANA timezone such as Europe/London.
	 * @returns This scheduled event.
	 */
	timezone(timezone: string): this {
		this.configuredTimezone = normalizeScheduleTimezone(timezone);

		return this;
	}

	/**
	 * Returns the first UTC minute after an instant on which this event is due.
	 *
	 * @param after - Instant the next run must follow.
	 * @returns The next due UTC minute.
	 */
	nextAfter(after: Date): Date {
		return nextScheduledMinute(this.frequency(), this.configuredTimezone, after);
	}

	/**
	 * Returns the normalized public schedule definition.
	 *
	 * @returns Validated schedule definition.
	 */
	definition(): scheduler.ScheduledTaskDefinition {
		const jobName = this.resolvedJobName();

		return {
			name: this.resolvedName(),
			kind: this.kind,
			frequency: this.frequency(),
			timezone: this.configuredTimezone,
			timing: describeScheduleTiming(this.frequency(), this.configuredTimezone),
			...(jobName ? {
				jobName,
			} : {}),
		};
	}

	/**
	 * Resolves the stable event name or throws when one is unavailable.
	 *
	 * @returns Stable event name.
	 */
	protected resolvedName(): string {
		const name = this.configuredName ?? this.defaultName();

		if (!name) {
			throw new Error(`${this.constructor.name} requires an explicit stable name.`);
		}

		return name;
	}

	/**
	 * Returns the frequency or throws when none was configured.
	 *
	 * @returns Configured frequency.
	 */
	private frequency(): scheduler.ScheduleFrequency {
		if (!this.configuredFrequency) {
			throw new Error(`Scheduled event "${this.resolvedName()}" requires a frequency.`);
		}

		return this.configuredFrequency;
	}

	/**
	 * Returns the default stable name supplied by the concrete event type.
	 *
	 * @returns Default name, or null when explicit naming is required.
	 */
	protected abstract defaultName(): string | null;

	/**
	 * Returns the known queue job name for public schedule inspection.
	 *
	 * @returns Queue job name, or null for calls and deferred factories.
	 */
	protected resolvedJobName(): string | null {
		return null;
	}
}
