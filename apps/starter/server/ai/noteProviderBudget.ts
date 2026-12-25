import { AIProviderBudgetDeniedError, type AIProviderBudgetHook, type AIProviderBudgetResult, type AIRecordIdentity } from '@db3.ai/app/ai';
import { defineCommand } from '@db3.ai/app/cli';
import type { Database } from '@db3.ai/app/db';
import { app } from '@db3.ai/app/server';
import { Note } from '../models/Note';
import { NoteProviderHold } from '../models/NoteProviderHold';

const holds = 'notes_ai_output_holds';
const identityPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const maximumAllowance = 1_000_000_000;
const defaultOutputTokens = 400;
const maximumProviderSeconds = 120;

/** Notes allowance and per-request provider time limit owned by the application. */
interface NoteOutputBudget {
	limit: number;
	windowSeconds: number;
}

/** Records a provider-confirmed measurement for an uncertain or abandoned hold through the Notes console. */
export const reconcileNoteProviderHoldCommand = providerHoldCommand(
	'notes:provider-budget:reconcile', 'Settle an uncertain or expired pending Notes hold using the provider-confirmed output token count.', false,
);

/** Records confirmed output after an older caller with no recovery deadline has stopped. */
export const recoverLegacyNoteProviderHoldCommand = providerHoldCommand(
	'notes:provider-budget:recover-legacy', 'Record confirmed output for a pending Notes hold created without a recovery deadline.', true,
);

/** Builds a console command that validates and records the operator's confirmed measurement. */
function providerHoldCommand(name: string, description: string, legacy: boolean) {
	return defineCommand({
		name,
		description,
		parameters: [{ name: 'holdId', required: true }, { name: 'outputTokens', required: true }],
		/** Validates the hold identity and token count before updating the ledger. */
		async handle(parameters) {
			const id = identity(parameters.holdId);
			const count = typeof parameters.outputTokens === 'string' && /^[0-9]+$/.test(parameters.outputTokens)
				? outputTokens(Number(parameters.outputTokens)) : null;
			if (!id || count === null) throw new Error('Supply a hold ULID and a confirmed unsigned output token count.');
			return reconcileHold(app().db, id, count, legacy);
		},
	});
}

/** Parses the optional per-note lifetime allowance and its bounded provider window. */
export function readNoteOutputBudget(): NoteOutputBudget | undefined {
	const raw = process.env.DB3_NOTES_AI_OUTPUT_BUDGET?.trim();
	if (!raw) return undefined;
	const limit = Number(raw);
	if (!/^[0-9]+$/.test(raw) || limit < 1 || limit > maximumAllowance) {
		throw new Error('DB3_NOTES_AI_OUTPUT_BUDGET must be an integer from 1 to 1000000000.');
	}
	const timeout = process.env.DB3_NOTES_AI_PROVIDER_TIMEOUT_SECONDS?.trim() || String(maximumProviderSeconds);
	const windowSeconds = Number(timeout);
	if (!/^[0-9]+$/.test(timeout) || windowSeconds < 1 || windowSeconds > maximumProviderSeconds) {
		throw new Error('DB3_NOTES_AI_PROVIDER_TIMEOUT_SECONDS must be an integer from 1 to 120.');
	}
	return { limit, windowSeconds };
}

/** Holds output allowance for each text request on a saved note, independently of provider choice. */
export function noteProviderBudget(database: () => Database, limit: number, windowSeconds = maximumProviderSeconds): AIProviderBudgetHook {
	return async input => {
		const endpoint = input.endpoint ?? '';
		const note = identity(input.scope);
		if (!note || !['/responses', '/chat/completions'].some(path => endpoint.endsWith(path))) return null;
		const owner = identity(input.user);
		if (!owner) throw new AIProviderBudgetDeniedError();
		const field = endpoint.endsWith('/responses') ? 'max_output_tokens'
			: 'max_tokens' in input.request && !('max_completion_tokens' in input.request) ? 'max_tokens' : 'max_completion_tokens';
		const requested = outputTokens(input.request[field]) || defaultOutputTokens;
		const requestId = identity(input.aiRequest);
		const root = identity(input.rootAiRequest) ?? requestId;
		const windowMs = windowSeconds * 1_000;
		const stopAt = performance.now() + windowMs;
		// The note lock fences concurrent allowance claims and a redelivered turn with unresolved provider work.
		const reservation = await database().transaction(async transaction => {
			if (!await Note.where({ id: note, owner }).forUpdate().first()) throw new AIProviderBudgetDeniedError();
			const total = await transaction.knex(holds).where({ note_id: note }).first(transaction.knex.raw(`
				COALESCE(SUM(CASE WHEN state IN ('settled','released','recovered') THEN COALESCE(reported_tokens,0)
					ELSE GREATEST(held_tokens,COALESCE(reported_tokens,0)) END),0) AS used,
				COALESCE(MAX(CASE WHEN root_request_id=? AND state IN ('pending','recovered') THEN 1 ELSE 0 END),0) AS blocked,
				CEIL(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6)) * 1000) AS db_now
			`, [root])) as { used: string | number; blocked: string | number; db_now: string | number };
			const heldTokens = Math.min(requested, limit - Number(total.used));
			if (heldTokens <= 0 || Number(total.blocked) > 0) throw new AIProviderBudgetDeniedError();
			const hold = NoteProviderHold.create({
				note, owner, provider: input.provider, model: input.model, state: 'pending', heldTokens,
				requestId, rootRequestId: root, reconcileAfterMs: Number(total.db_now) + windowMs,
			});
			await hold.save();
			return { id: hold.id!, heldTokens };
		});
		return {
			request: { ...input.request, [field]: reservation.heldTokens },
			deadline: new Date(Date.now() + Math.floor(stopAt - performance.now())),
			/** Commits evidence to the reserved row after the HTTP call has finished. */
			settle: result => settleHold(database(), reservation.id, note, result),
		};
	};
}

/** Normalizes trusted IDs from tracked records and literal identities. */
function identity(value: AIRecordIdentity | string | null | undefined): string | null {
	const id = typeof value === 'string' ? value : value?.id;
	return typeof id === 'string' && identityPattern.test(id) ? id : null;
}

/** Reads only a valid count for the portable unsigned token column. */
function outputTokens(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
}

/** Stores one terminal observation. Incomplete or unmeasured calls keep their hold. */
async function settleHold(database: Database, id: string, note: string, result: AIProviderBudgetResult): Promise<void> {
	const usage = result.payload?.usage as Record<string, unknown> | null | undefined;
	const reported = result.beforeDispatch ? 0 : outputTokens(usage?.output_tokens ?? usage?.completion_tokens);
	const state = result.beforeDispatch ? 'released' : result.uncertain || reported === null ? 'uncertain' : 'settled';
	// A provider can report more than its cap. Lock the same note as admission before making that usage visible.
	await database.transaction(async transaction => {
		await Note.where('id', note).forUpdate().first();
		const knex = transaction.knex;
		await knex(holds).where({ id, state: 'pending' }).update({
			state, reported_tokens: reported, provider_status: result.status, settled_at: knex.fn.now(3),
		});
	});
}

/** Applies confirmed usage under the admission lock and keeps abandoned turns fenced. */
async function reconcileHold(database: Database, id: string, output: number, legacy: boolean): Promise<{ holdId: string; reportedTokens: number }> {
	const row = await database.knex(holds).where({ id }).first('note_id') as { note_id: string } | undefined;
	if (!row) throw new Error('Provider hold is unavailable.');
	const eligible = legacy
		? "state='pending' AND reconcile_after_ms IS NULL"
		: "(state='uncertain' OR (state='pending' AND reconcile_after_ms <= UNIX_TIMESTAMP(CURRENT_TIMESTAMP(6))*1000))";
	const recorded = legacy ? "state='recovered' AND reconcile_after_ms IS NULL" : "state IN ('settled','recovered')";
	// Commit under the note lock so admission cannot consume allowance while a hold is being reconciled.
	await database.transaction(async transaction => {
		await Note.where('id', row.note_id).forUpdate().first();
		const knex = transaction.knex;
		const updated = await knex(holds).where({ id }).whereRaw(eligible).update({
			state: knex.raw("IF(state='pending','recovered','settled')"), reported_tokens: output, settled_at: knex.fn.now(3),
		});
		if (!updated && !await knex(holds).where({ id, reported_tokens: output }).whereRaw(recorded).forUpdate().first('id')) {
			throw new Error(legacy ? 'Only pending provider holds without a recorded deadline can be recovered.'
				: 'Only uncertain or expired pending provider holds can be reconciled.');
		}
	});
	return { holdId: id, reportedTokens: output };
}
