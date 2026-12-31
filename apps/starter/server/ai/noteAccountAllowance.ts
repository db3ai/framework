import { AIAllowanceExceededError, type AIAllowanceChecker } from '@db3.ai/app/ai';
import { BillingCreditsExhaustedError } from '@db3.ai/app/billing';
import { app } from '@db3.ai/app/server';

/** Checks the account wallet and applies an optional priced operation using its saved request ID. */
export const noteAccountAllowance: AIAllowanceChecker = async input => {
	const ownerId = typeof input.user === 'string' ? input.user : input.user?.id == null ? '' : String(input.user.id);
	if (!ownerId) {
		if (input.usage) throw new Error('An account is required for priced Notes AI work.');
		return;
	}
	const credits = app().billing.credits;
	const ref = { ownerId, wallet: 'notes-ai', bucket: input.usage?.bucket ?? 'ai' };
	if (!input.usage) {
		if (!await credits.canStart(ref)) throw new AIAllowanceExceededError();
		return;
	}
	const key = input.usage.idempotencyKey?.trim() || (input.aiRequest?.id ? `ai-request:${input.aiRequest.id}` : '');
	if (!key) throw new Error('Priced Notes AI work requires a saved request or an explicit key.');
	try {
		await credits.spendForAdmission({ ...ref, key, source: 'notes-ai', credits: input.usage.credits });
	} catch (error) {
		if (error instanceof BillingCreditsExhaustedError) throw new AIAllowanceExceededError();
		throw error;
	}
};
