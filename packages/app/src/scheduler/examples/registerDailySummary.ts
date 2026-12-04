import { app } from '@db3.ai/app/server';
import { WriteDailySummaryJob } from './WriteDailySummaryJob';

/**
 * Registers one daily report. Call once at boot in every process; a process that
 * takes queue jobs keeps the next 09:00 run queued as a delayed job.
 */
export function registerDailySummary(): void {
	app().queue.registerJob(WriteDailySummaryJob);
	app().scheduler.job(WriteDailySummaryJob).dailyAt('09:00').timezone('UTC');
}
