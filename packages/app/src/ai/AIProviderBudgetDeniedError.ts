import { QueueTerminalError } from '@db3.ai/app/queue';

/** Stable code for budget refusal before a provider request is dispatched. */
export const AI_PROVIDER_BUDGET_DENIED = 'provider_budget_denied';

/** Refuses an outbound provider call under application policy and terminates this queued delivery. */
export class AIProviderBudgetDeniedError extends QueueTerminalError {
	readonly code = AI_PROVIDER_BUDGET_DENIED;

	/** Provides a safe refusal that survives provider SDK error wrapping. */
	constructor() {
		super('The AI provider budget does not allow this request.');
		this.name = 'AIProviderBudgetDeniedError';
	}
}
