import { randomUUID } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

/** An operator-owned, private activity file for one admitted workspace attempt. */
export class WorkspaceRunActivity {
	/** Wraps the already-open handle that stays alive through the attempt. */
	private constructor(private readonly file: FileHandle) {}

	/** Opens an exclusive file containing trusted scope and retry identity. */
	static async open(directory: string, attempt: {
		requestId: string;
		workspaceId: string;
		attempt: number;
		providerFinalized: boolean;
	}): Promise<WorkspaceRunActivity> {
		const name = `${attempt.requestId}-${attempt.attempt}-${randomUUID()}.jsonl`;
		const activity = new WorkspaceRunActivity(await open(join(directory, name), 'ax', 0o600));
		try {
			await activity.record('attempt.opened', attempt);
			return activity;
		} catch (error) {
			await activity.file.close();
			throw error;
		}
	}

	/** Appends only the selected operator-facing activity fields. */
	async record(event: string, fields: Record<string, unknown> = {}): Promise<void> {
		await this.file.appendFile(JSON.stringify({ event, ...fields }) + '\n');
	}

	/** Releases the descriptor even when the final activity line cannot be written. */
	async close(): Promise<void> {
		try {
			await this.record('attempt.closed');
		} finally {
			await this.file.close();
		}
	}
}
