import { AIConfigurationError, AI_PROVIDER, type Ai, type AIProviderSelection } from '@db3.ai/app/ai';
import { z } from 'zod';

const providerChoices = z.array(z.strictObject({
	provider: z.enum(AI_PROVIDER),
	model: z.string().refine(value => value === '' || Boolean(value.trim()) && Buffer.byteLength(value) <= 255).nullish(),
}));

/** Loads a server-owned ordered selection without taking provider policy from a request. */
export function readNotesProviderSelection(variable: string): AIProviderSelection | undefined {
	const value = process.env[variable]?.trim();
	if (!value) return undefined;
	const invalid = () => new Error(`${variable} must contain a JSON array of provider choices.`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw invalid();
	}
	const choices = providerChoices.safeParse(parsed);
	if (!choices.success) throw invalid();
	const names = choices.data.map(choice => choice.provider);
	if (!choices.data.some(choice => choice.model)) return names;
	if (new Set(names).size !== names.length) {
		throw new Error(`${variable} must use unique providers when pinning models.`);
	}
	return Object.fromEntries(choices.data.map(choice => [choice.provider, choice.model || '']));
}

/** Reports whether the host can resolve a provider for the selected Notes operation. */
export function hasNotesProvider(ai: Ai, selection: AIProviderSelection | null = null): boolean {
	try {
		return ai.resolveProviders(selection).length > 0;
	} catch (error) {
		if (error instanceof AIConfigurationError) return false;
		throw error;
	}
}
