import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LoggingOptions } from '@db3.ai/app/logging';

/** Selects an explicit local incident journal alongside normal operator output. */
export function notesLogDestinations(previewMail: boolean): LoggingOptions | undefined {
	const directory = process.env.DB3_NOTES_LOG_DIRECTORY?.trim();
	if (!directory) return;
	return { transports: [
		{ type: 'console', level: 'warn' },
		{ type: 'file', level: 'info', destination: join(directory, 'application.jsonl') },
		{ type: 'custom', level: 'info',
			/** Opens a fresh journal that only receives redacted framework records. */
			create() {
				mkdirSync(directory, { recursive: true, mode: 0o700 });
				const file = openSync(join(directory, 'incidents.jsonl'), 'a', 0o600);
				return {
					/** Appends a complete framework record to the private journal. */
					write(line) { writeFileSync(file, line.trimEnd() + '\n'); },
					/** Flushes accepted journal records before the host exits. */
					async flush() { fsyncSync(file); },
					/** Releases the journal descriptor when the logger closes. */
					async close() { closeSync(file); },
				};
			},
		},
		...(previewMail ? [{ type: 'email' as const, to: 'operator@example.test', subjectPrefix: 'Notes incident' }] : []),
	] };
}
