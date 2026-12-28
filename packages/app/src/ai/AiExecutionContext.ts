import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentPersistenceState } from './contracts/Agent';
import type { AIResponseLogOptions } from './contracts/AI';
import { AIRequestError } from './AIErrors';

/** Request-local parentage for provider calls made by tools or nested agents. */
export const aiExecutionContext = new AsyncLocalStorage<AgentPersistenceState>();

/** Inherits the active attempt without allowing nested work to create a second root debit. */
export function scopedAiOptions<T extends AIResponseLogOptions>(options: T, scopeField: string): T {
	const state = aiExecutionContext.getStore();
	if (!state) return options;
	const scoped = {
		conversation: state.conversation,
		parentAiRequest: state.aiRequest,
		user: state.aiRequest.user,
		[scopeField]: (state.aiRequest as unknown as Record<string, unknown>)[scopeField],
		...options,
	};
	if (state.creditWallet && (scoped.saveAiResponse === false ||
		!sameIdentity(scoped.parentAiRequest, state.aiRequest) || !sameIdentity(scoped.user, state.aiRequest.user) ||
		!sameIdentity(scoped[scopeField], state.aiRequest.get(scopeField)))) {
		throw new AIRequestError('AI request lineage is unavailable.', 'ai_request_unavailable');
	}
	return scoped;
}

/** Compares a persisted identity with an equivalent model reference or id supplied by the application. */
function sameIdentity(left: unknown, right: unknown): boolean {
	const leftId = left && typeof left === 'object' && 'id' in left ? left.id : left;
	const rightId = right && typeof right === 'object' && 'id' in right ? right.id : right;
	return (leftId ?? null) === (rightId ?? null);
}
