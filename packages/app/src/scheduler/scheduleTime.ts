import type { ScheduleFrequency } from './contracts';

const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Validates and normalizes one daily wall-clock time.
 *
 * @param value - Candidate time in 24-hour HH:mm form.
 * @returns Validated time.
 */
export function normalizeDailyTime(value: string): string {
	const normalized = value.trim();

	if (!DAILY_TIME_PATTERN.test(normalized)) {
		throw new Error(`Invalid daily schedule time "${value}". Use HH:mm in 24-hour time.`);
	}

	return normalized;
}

/**
 * Validates one IANA timezone using the platform Intl implementation.
 *
 * @param value - Candidate IANA timezone.
 * @returns Validated timezone.
 */
export function normalizeScheduleTimezone(value: string): string {
	const normalized = value.trim();

	try {
		new Intl.DateTimeFormat('en-GB', {
			timeZone: normalized,
		}).format(new Date(0));
	} catch {
		throw new Error(`Invalid scheduler timezone "${value}". Use an IANA timezone name.`);
	}

	return normalized;
}

/**
 * Returns whether a UTC instant matches one daily local schedule.
 *
 * @param instant - UTC instant being evaluated.
 * @param time - Local HH:mm schedule time.
 * @param timezone - IANA timezone used for local interpretation.
 * @returns True when the local hour and minute match.
 */
export function dailyScheduleIsDue(
	instant: Date,
	time: string,
	timezone: string,
): boolean {
	const parts = new Intl.DateTimeFormat('en-GB', {
		timeZone: timezone,
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(instant);
	const hour = parts.find(part => part.type === 'hour')?.value;
	const minute = parts.find(part => part.type === 'minute')?.value;

	return `${hour}:${minute}` === time;
}

/**
 * Floors an instant to its canonical UTC minute.
 *
 * @param instant - Instant to normalize.
 * @returns New Date at second and millisecond zero.
 */
export function utcMinute(instant: Date): Date {
	const time = instant.getTime();

	if (!Number.isFinite(time)) {
		throw new Error('Scheduler requires a valid evaluation date.');
	}

	return new Date(Math.floor(time / 60_000) * 60_000);
}

/**
 * Returns the first UTC minute strictly after `after` on which a schedule is due.
 * Daily times are looked up in their timezone; a local time skipped by a clock change
 * (such as 01:30 when clocks go forward) is skipped that day, as before.
 *
 * @param frequency - Minute, hourly or daily cadence.
 * @param timezone - IANA timezone used for daily times.
 * @param after - Instant the next run must follow.
 * @returns The next due UTC minute.
 * @example nextScheduledMinute({ type: 'daily', time: '05:00' }, 'UTC', new Date('2026-12-04T06:00:00Z')) // 2026-12-05T05:00Z
 */
export function nextScheduledMinute(frequency: ScheduleFrequency, timezone: string, after: Date): Date {
	const first = utcMinute(after).getTime() + 60_000;
	if (frequency.type === 'minute') {
		const step = (frequency.interval ?? 1) * 60_000;
		return new Date(Math.ceil(first / step) * step);
	}
	if (frequency.type === 'hourly') return new Date(Math.ceil(first / 3_600_000) * 3_600_000);
	// Every timezone offset is a whole number of quarter hours, so only minutes matching the
	// local minute modulo 15 can be due. Three days covers clock changes that skip a day's time.
	const localMinute = Number(frequency.time.slice(3));
	for (let time = first; time < first + 3 * 86_400_000; time += 60_000) {
		if (new Date(time).getUTCMinutes() % 15 !== localMinute % 15) continue;
		if (dailyScheduleIsDue(new Date(time), frequency.time, timezone)) return new Date(time);
	}
	throw new Error(`No ${frequency.time} ${timezone} in the next three days.`);
}

/**
 * Reads a schedule's timing as words, for lists and for Cloud's process view.
 * @param frequency - The schedule's frequency.
 * @param timezone - IANA timezone a daily time is read in.
 * @returns For example "Every 5 minutes", "Hourly" or "Daily at 05:00 UTC".
 */
export function describeScheduleTiming(frequency: ScheduleFrequency, timezone: string): string {
	if (frequency.type === 'minute') return frequency.interval && frequency.interval > 1 ? `Every ${frequency.interval} minutes` : 'Every minute';
	if (frequency.type === 'hourly') return 'Hourly';
	return `Daily at ${frequency.time} ${timezone}`;
}
