import { readFileSync } from 'node:fs';
import { FlowDefinitionConflictError, FlowDefinitionError, isFlowGraphDefinition, type FlowGraphDefinition } from '@db3.ai/app/flows';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkflowApplication } from './WorkflowApplication';
import { HttpError } from '../http/errors';
import { registerWorkflowRuns } from './registerWorkflowRuns';

const catalogue = '/api/workflow-designer/flows';
const document = '/notes/workflows';
export const flowDesignerApiPrefix = '/api/workflow-designer/';
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";
const digest = /^[0-9a-f]{64}$/;
const envelopeLimit = 260 * 1024;

interface Draft {
	definition: FlowGraphDefinition;
	expectedRevision?: string | null;
}

/** Installs the private shared browser editor over the host's actual workflow service. */
export async function registerWorkflowDesigner(server: FastifyInstance, app: WorkflowApplication, authorize: (request: FastifyRequest) => Promise<void>): Promise<void> {
	const { page, style, script } = JSON.parse(readFileSync(new URL('./workflow-designer-assets.json', import.meta.url), 'utf8')) as Record<'page' | 'style' | 'script', string>;
	await server.register(async scope => {
		scope.addHook('onRequest', async (request, reply) => {
			reply.header('cache-control', 'private, no-store');
			await authorize(request);
		});
		scope.get(document, async (_request, reply) => reply.header('content-security-policy', contentPolicy).type('text/html; charset=utf-8').send(page));
		scope.get('/assets/notes-workflows/editor.css', async (_request, reply) => reply.type('text/css; charset=utf-8').send(style));
		scope.get('/assets/notes-workflows/editor.mjs', async (_request, reply) => reply.type('text/javascript; charset=utf-8').send(script));
		scope.get(catalogue, async () => ({
			flows: await app.flows.listDefinitions(),
			blocks: app.flows.blockMetadata(),
		}));
		scope.get<{ Params: { key: string } }>(`${catalogue}/:key`, async request => {
			const { key } = request.params;
			const match = (await app.flows.listDefinitions()).find(flow => flow.id === key || flow.name === key);
			if (!match) throw new HttpError(404, 'Workflow not found.');
			return app.flows.definition(match.id);
		});
		scope.put<{ Params: { key: string }; Body: Draft }>(`${catalogue}/:key`, { bodyLimit: envelopeLimit }, async (request, reply) => {
			const body = readDraft(request.body, request.params.key);
			try {
				return await app.flows.saveDefinition(body.definition, {
					expectedRevision: body.expectedRevision ?? null, uniqueName: true,
				});
			} catch (error) {
				if (error instanceof FlowDefinitionConflictError) return reply.code(409).send({
					error: 'definition_conflict', message: 'Workflow source changed. Reopen the flow before saving.',
				});
				if (error instanceof FlowDefinitionError) return reply.code(422).send({
					error: 'invalid_definition', message: 'Check the workflow definition.', issues: error.issues,
				});
				throw error;
			}
		});
		registerWorkflowRuns(scope, app, catalogue, envelopeLimit);
	});
}

/** Checks the write envelope before the framework compiler validates the graph. */
function readDraft(body: Draft, key: string): Draft {
	if (!body || typeof body !== 'object' || !isFlowGraphDefinition(body.definition) || body.definition.id !== key
		|| !body.definition.steps || typeof body.definition.steps !== 'object' || Array.isArray(body.definition.steps)
		|| !body.definition.inputs || typeof body.definition.inputs !== 'object' || Array.isArray(body.definition.inputs)
		|| !Array.isArray(body.definition.edges)
		|| (body.expectedRevision != null && (typeof body.expectedRevision !== 'string' || !digest.test(body.expectedRevision)))
		|| Object.keys(body).some(field => field !== 'definition' && field !== 'expectedRevision')) {
		throw new HttpError(400, 'Check the workflow ID, revision and submitted definition.');
	}
	return body;
}
