import { QueueableJob } from '../queue';
import { app } from '../server';
import type { FlowValues } from './contracts';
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

	/** Starts the flow through the active app's Flows service. */
	async handle(): Promise<void> {
		await app<AppDatabaseProvider & { flows: { start(flow: string, input: FlowValues): Promise<unknown> } }>().flows.start(this.data.flow, this.data.input);
	}
}
