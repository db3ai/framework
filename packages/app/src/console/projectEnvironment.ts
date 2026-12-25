import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'dotenv';

/** Reads one project's local settings without changing the host environment. */
export function readProjectEnvironment(directory: string): Record<string, string> {
	try {
		return parse(readFileSync(join(directory, '.env'), 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
		throw error;
	}
}
