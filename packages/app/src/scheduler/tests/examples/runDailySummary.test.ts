import { expect, it } from 'vitest';
import { runDailySummary } from '../../examples/runDailySummary';
import { runScheduledReplay } from '../../examples/runScheduledReplay';

it('keeps one next run queued and runs a schedule through real SQL queue claims', async () => {
	expect(await runDailySummary()).toEqual({
		waiting: 1, nextAt: '09:00', processed: 'succeeded', ranStatus: 'succeeded',
		text: 'Daily summary ready', stillWaiting: 1,
	});
});

it('recovers a scheduled job while retaining the original terminal occurrence and failure', async () => {
	expect(await runScheduledReplay()).toEqual({
		originalStatus: 'failed', replacementStatus: 'succeeded', linked: true, newIdentity: true,
		text: 'Summary: Recovered', nextRunWaiting: 1, retainedFailures: 1, waitingJobs: 1,
	});
});
