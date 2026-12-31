import { createApp, h } from 'vue';
import {
	FlowEditor, type FlowEditorCatalog, type FlowEditorClient, type FlowRunDetailsRecord,
	type FlowRunPage, type FlowRunRecord,
} from '@db3.ai/flow-designer';
import type { StoredFlowDefinition } from '@db3.ai/app/flows';
import '@db3.ai/flow-designer/editor.css';
import './notesWorkflowDesigner.css';

const catalogue = '/api/workflow-designer/flows';
const runs = '/api/workflow-designer/runs';

/** Shares workflow authoring and durable run inspection across the three Notes hosts. */
const client: FlowEditorClient = {
	catalog: () => request<FlowEditorCatalog>(catalogue),
	definition: key => request<StoredFlowDefinition>(`${catalogue}/${encodeURIComponent(key)}`),
	save: (definition, expectedRevision) => request<StoredFlowDefinition>(
		`${catalogue}/${encodeURIComponent(definition.id)}`,
		{ method: 'PUT', body: JSON.stringify({ definition, expectedRevision: expectedRevision ?? null }) },
	),
	runs: (id, { status, search, page, perPage }) => {
		const query = new URLSearchParams({ page: String(page), perPage: String(perPage) });
		if (status) query.set('status', status);
		if (search) query.set('search', search);
		return request<FlowRunPage>(`${catalogue}/${encodeURIComponent(id)}/runs?${query}`);
	},
	run: async (id, input) => (await request<{ run: FlowRunRecord }>(
		`${catalogue}/${encodeURIComponent(id)}/runs`, { method: 'POST', body: JSON.stringify({ input }) },
	)).run,
	runDetails: id => request<FlowRunDetailsRecord>(`${runs}/${encodeURIComponent(id)}`),
	replay: async (id, definition) => (await request<{ run: FlowRunRecord }>(
		`${runs}/${encodeURIComponent(id)}/replay`, { method: 'POST', body: JSON.stringify({ definition }) },
	)).run,
};

/** Reads an authorized response and displays any graph issues through the editor. */
async function request<T>(path: string, options?: RequestInit): Promise<T> {
	const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json' } });
	const body = await response.json().catch(() => ({})) as T & {
		message?: string;
		issues?: { path: string; message: string }[];
	};
	if (!response.ok) {
		const issues = body.issues?.map(issue => `${issue.path}: ${issue.message}`).join('\n');
		throw new Error(issues || body.message || `Notes returned HTTP ${response.status}.`);
	}
	return body;
}

createApp({ render: () => h(FlowEditor, { client, autoRefreshRun: false }) }).mount('#workflow-editor');
