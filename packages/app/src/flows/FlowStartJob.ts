import { QueueableJob, type QueueableJobContext } from '../queue';
import { SCHEDULED_OCCURRENCE_ORIGIN } from '../scheduler/constants';
import { app } from '../server';
import type { FlowValues } from './contracts';
import type { Flows } from './Flows';
import type { AppDatabaseProvider } from '../server';

/** Serialized payload for one scheduled flow start. */
export interface FlowStartJobData extends Record<string, unknown> {
	/** Flow id or name. */
	flow: string;
	/** Fixed inputs from the schedule trigger. */
	input: FlowValues;
}

/** Starts a flow run from a `trigger.schedule`; the run's steps then go on the `flows` queue. */
export class FlowStartJob extends QueueableJob<FlowStartJobData> {
	static readonly jobName = 'flow.start';

	/** Starts a scheduled occurrence once, or runs an ordinary console dispatch. */
	async handle(context?: QueueableJobContext): Promise<void> {
		const flows = app<AppDatabaseProvider & { flows: Pick<Flows, 'start' | 'startScheduled'> }>().flows;
		if (context?.job.payload.origin?.type === SCHEDULED_OCCURRENCE_ORIGIN) {
			await flows.startScheduled(this.data.flow, this.data.input, context);
			return;
		}
		await flows.start(this.data.flow, this.data.input);
	}
}
