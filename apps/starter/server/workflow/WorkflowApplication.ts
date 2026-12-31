import { statSync } from 'node:fs';
import { App, type AppOptions } from '@db3.ai/app';
import { hasNotesProvider } from '../ai/notesProvider';
import { FileFlowDefinitionStore, Flows } from '@db3.ai/app/flows';
import { workflowSource } from './workflowSource';
import { noteWorkflowBlocks } from './noteWorkflowBlocks';

/** Configures Notes triggers and workers from the same application-owned definitions. */
export class WorkflowApplication extends App {
	#schedules?: Promise<string[]>;
	readonly #definitions: FileFlowDefinitionStore;
	readonly editableWorkflowDirectory: boolean;

	/** Shares the starter's services and uses its configured workflow path. */
	constructor(options: AppOptions, source: string) {
		super(options);
		this.editableWorkflowDirectory = statSync(source).isDirectory();
		this.#definitions = new FileFlowDefinitionStore(this.editableWorkflowDirectory
			? { root: source, maxBytes: 256 * 1024, topLevelOnly: true }
			: { source: workflowSource(source) });
	}

	/** Registers this application's declared schedules once per queue host. */
	registerWorkflowSchedules(): Promise<string[]> {
		return this.#schedules ??= this.#registerCatalogue().catch(error => {
			this.#schedules = undefined;
			throw error;
		});
	}

	/** Checks the complete catalogue and its child calls before opening any runtime role. */
	async #registerCatalogue(): Promise<string[]> {
		const names = new Set<string>();
		const definitions = await this.flows.listDefinitions();
		if (!definitions.length) throw new Error('The Notes workflow directory needs at least one .flow.json file.');
		for (const { id, name } of definitions) {
			if (names.has(name)) throw new Error(`Duplicate Notes workflow name "${name}".`);
			names.add(name);
			const { definition } = await this.flows.definition(id);
			await this.flows.checkDefinition(definition);
		}
		return await this.flows.triggers.schedule(this.scheduler);
	}

	/** Supplies the same durable graph service to the HTTP adapters, scheduler and queue. */
	override get flows(): Flows {
		return this.service('flows', () => new Flows({
			queue: this.queue,
			definitions: this.#definitions,
			blocks: noteWorkflowBlocks(this, hasNotesProvider(this.ai)),
		}));
	}
}
