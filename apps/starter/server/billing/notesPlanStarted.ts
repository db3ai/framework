import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BillingService } from '@db3.ai/app/billing';

/** Shares the demo's optional plan listener between webhook intake and console replay. */
export function registerNotesPlanStarted(billing: BillingService): (() => void) | undefined {
	const path = process.env.DB3_NOTES_PLAN_STARTED_FILE;
	if (path) return billing.onPlanStarted(event => writePlanStarted(path, event));
}

/** Makes the latest activation visible as a complete JSON file. */
async function writePlanStarted(path: string, event: { ownerId: string; plan: string }): Promise<void> {
	const temporary = join(dirname(path), '.plan-started-' + randomUUID());
	try {
		await writeFile(temporary, JSON.stringify(event), { flag: 'wx', mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}
