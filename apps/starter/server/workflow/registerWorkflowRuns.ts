import { RecordNotFoundError } from '@db3.ai/app/db';
import {
	FlowDefinitionError, FlowDefinitionNotFoundError, FlowRunInputError, FLOW_RUN_STATUS,
	type FlowRunStatus, type FlowValue, type FlowValues,
} from '@db3.ai/app/flows';
import { isUlid } from '@db3.ai/pure/ulid';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { HttpError } from '../http/errors';
import type { WorkflowApplication } from './WorkflowApplication';

const runs = '/api/workflow-designer/runs';
const statuses = new Set<string>(Object.values(FLOW_RUN_STATUS));
type RunKey = { key: string };
type RunFilters = { status?: string; search?: string; page?: string; perPage?: string };

/** Exposes run history inside the already-authorized Notes Workflow Designer scope. */
export function registerWorkflowRuns(scope: FastifyInstance, app: WorkflowApplication, catalogue: string, bodyLimit: number): void {
	const flowRuns = `${catalogue}/:key/runs`;
	scope.get<{ Params: RunKey; Querystring: RunFilters }>(flowRuns, async request => {
		const { key } = request.params;
		const { status, search, page, perPage } = request.query;
		if (!isCanonicalRunID(key) || (status && !statuses.has(status)) || (search !== undefined && typeof search !== 'string')) {
			throw new HttpError(400, 'Check the workflow run filters.');
		}
		const result = await app.flows.findRuns(key, {
			status: status as FlowRunStatus | undefined, search, page: pageNumber(page, 1), perPage: pageNumber(perPage, 20),
		});
		return { runs: result.runs.map(run => withoutStack(run.toJSON())), total: result.total };
	});
	scope.post<{ Params: RunKey }>(flowRuns, { bodyLimit }, async (request, reply) => {
		const body = readRunBody(request.body, false);
		try {
			const run = await app.flows.run(request.params.key, body.input ?? {});
			return reply.code(202).send({ run: withoutStack(run.toJSON()) });
		} catch (error) {
			return workflowRunError(reply, error);
		}
	});
	scope.get<{ Params: RunKey }>(`${runs}/:key`, async (request, reply) => {
		const key = checkedRunID(request.params.key);
		try {
			const details = await app.flows.runDetails(key);
			const source = details.run.definitionSnapshot;
			return {
				run: withoutStack(details.run.toJSON()),
				steps: details.steps.map(step => {
					const record = withoutStack(step.toJSON());
					const config = source?.steps[step.blockId!]?.config;
					return { ...record, input: omitOldEnvironmentValues(step.input, config) };
				}),
				events: details.events.map(event => {
					const record = event.toJSON();
					return { ...record, data: timelineData(event.type, event.data) };
				}),
			};
		} catch (error) {
			return workflowRunError(reply, error);
		}
	});
	scope.post<{ Params: RunKey }>(`${runs}/:key/replay`, { bodyLimit }, async (request, reply) => {
		const key = checkedRunID(request.params.key);
		const body = readRunBody(request.body, true);
		try {
			const run = await app.flows.replay(key, body);
			return reply.code(202).send({ run: withoutStack(run.toJSON()) });
		} catch (error) {
			return workflowRunError(reply, error);
		}
	});
}

/** Parses the same positive decimal query fields accepted by the native hosts. */
function pageNumber(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	if (typeof raw !== 'string' || !/^\d+$/.test(raw) || value < 1 || value > 2_147_483_647) {
		throw new HttpError(400, 'Check the workflow run filters.');
	}
	return value;
}

/** Rejects invalid run identities before accessing stored history. */
function checkedRunID(key: string): string {
	if (!isCanonicalRunID(key)) throw new HttpError(404, 'Workflow run not found.');
	return key;
}

/** Matches the canonical identifier emitted by all three Notes editions. */
function isCanonicalRunID(key: string): boolean {
	return isUlid(key) && key === key.toUpperCase();
}

/** Validates the envelope before the framework validates the selected graph's input values. */
function readRunBody(untrusted: unknown, replay: boolean): { input?: FlowValues; definition?: 'original' | 'latest' } {
	const message = replay ? 'Choose the original or latest workflow definition.' : 'Check the workflow run input.';
	if (!isRecord(untrusted)) throw new HttpError(400, message);
	const { definition, input } = untrusted;
	if (Object.keys(untrusted).some(key => key !== 'input' && !(replay && key === 'definition'))
		|| (input != null && !isRecord(input))
		|| (replay && definition !== 'original' && definition !== 'latest')) {
		throw new HttpError(400, message);
	}
	return { input: input as FlowValues | undefined, definition: definition as 'original' | 'latest' | undefined };
}

/** Identifies a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Omits diagnostics that expose a deployed host's internal stack frames. */
function withoutStack(record: Record<string, unknown>): Record<string, unknown> {
	const { error } = record;
	return isRecord(error) ? { ...record, error: { name: error.name, message: error.message } } : record;
}

/** Removes direct environment lookups captured by earlier workflow workers. */
function omitOldEnvironmentValues(input: FlowValues | null, config?: FlowValues): FlowValues | null {
	if (!input) return null;
	return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, hasEnvironmentReference(config?.[key]) ? null : value]));
}

/** Finds a direct environment lookup anywhere in an authored setting. */
function hasEnvironmentReference(value: FlowValue | undefined): boolean {
	if (typeof value === 'string') return /\{\{\s*env\./.test(value);
	return value != null && typeof value === 'object' && Object.values(value).some(hasEnvironmentReference);
}

/** Strips stack frames from lifecycle events while preserving their public messages and receipts. */
function timelineData(kind: string | null, data: FlowValue | null): FlowValue | null {
	if (data === null || !isRecord(data)) return data;
	if (kind === 'step.failed' || kind === 'run.failed') return { name: String(data.name), message: String(data.message) };
	if (kind === 'step.retrying' && isRecord(data.error)) {
		return { ...data, error: { name: String(data.error.name), message: String(data.error.message) } };
	}
	return data;
}

/** Maps expected source and run failures to operator-facing responses. */
function workflowRunError(reply: FastifyReply, error: unknown): FastifyReply {
	if (error instanceof RecordNotFoundError) throw new HttpError(404, 'Workflow run not found.');
	if (error instanceof FlowDefinitionNotFoundError) throw new HttpError(404, 'Workflow not found.');
	if (error instanceof FlowRunInputError) throw new HttpError(422, 'Check the workflow run input.');
	if (error instanceof FlowDefinitionError) {
		return reply.code(422).send({ error: 'invalid_definition', message: 'Check the workflow definition.', issues: error.issues });
	}
	throw error;
}
