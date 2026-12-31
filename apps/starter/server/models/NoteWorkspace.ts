import { ActiveRecord } from '@db3.ai/app/db';

/** Credentials used only by the workspace's server-side mail integration. */
export interface WorkspaceIntegrationSettings {
	workspaceId: string;
	apiKey: string;
}

/** Notes-owned scope and retained data for the optional workspace feature. */
export class NoteWorkspace extends ActiveRecord.define({
	table: 'notes_workspaces',
	fields: field => ({
		id: field.ulid(),
		owner: field.string({ required: true, length: 26, maxLength: 26 }),
		name: field.string({ required: true, length: 80, maxLength: 80 }),
		memo: field.text(),
		integrationSettings: field.encryptedJson<WorkspaceIntegrationSettings>({
			column: 'integration_settings', selectedByDefault: false,
		}),
	}),
}) {}
