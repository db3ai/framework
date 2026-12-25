import { FileFlowDefinitionStore, FlowDefinitionConflictError, type FlowGraphDefinition } from '@db3.ai/app/flows';

interface Request {
	operation: 'read' | 'list' | 'write';
	directory: string;
	id: string;
	definition: FlowGraphDefinition;
	path?: string;
	revision?: string;
	createOnly?: boolean;
}

/** Runs one public store operation with the contract fixture's process-local request. */
async function run(request: Request): Promise<unknown> {
	const store = new FileFlowDefinitionStore({ root: request.directory });
	switch (request.operation) {
		case 'list': return (await store.list()).map(({ id, name, path, revision }) => ({ id, name, path, revision }));
		case 'read': return store.read(request.id);
		case 'write': return store.write(request.definition, {
			path: request.path,
			expectedRevision: request.createOnly ? null : request.revision,
		});
	}
}

const request = JSON.parse(process.env.DB3_FLOW_FILE_PROBE ?? '') as Request;
try {
	console.log('DB3_FLOW_FILE ' + JSON.stringify({ value: await run(request) }));
} catch (error) {
	console.log('DB3_FLOW_FILE ' + JSON.stringify({ error: error instanceof FlowDefinitionConflictError ? 'conflict' : 'invalid' }));
}
