import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ScheduledJob } from '../../packages/app/src/scheduler/ScheduledJob';

type Timing = { kind: string; minutes?: number; time?: string; timezone?: string };
const fixture = JSON.parse(await readFile(new URL('../fixtures/scheduler-v1.json', import.meta.url), 'utf8'));

/** Exercises the pinned fluent scheduler rather than duplicating its calendar calculations. */
function schedule(timing: Timing) {
	const job = new ScheduledJob(() => { throw new Error('Calendar inspection does not construct the job'); }).name('notes.workspace-summary');
	if (timing.kind === 'daily') return job.dailyAt(timing.time!).timezone(timing.timezone!);
	if (timing.kind === 'hourly') return job.hourly();
	return job.everyMinutes(timing.minutes!);
}

test('scheduler calendar and declaration validation match version 1', () => {
	for (const entry of fixture.calendar) {
		const job = schedule(entry);
		assert.equal(job.nextAfter(new Date(entry.after)).toISOString(), new Date(entry.next).toISOString(), entry.label);
		assert.equal(job.definition().timing, entry.timing, entry.label);
	}
	for (const entry of fixture.invalid) assert.throws(() => schedule(entry));
});
