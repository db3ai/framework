import { readFile } from 'node:fs/promises';
import { app } from '../../server';
import type { SchemaInspectionReport } from '../migrations/DatabaseSchemaInspector';
import { parseSchemaSnapshot } from '../migrations/SchemaSnapshotSerializer';

/** Reads a reviewed snapshot and compares its named model requirements with the configured MariaDB catalog. */
export default async function inspectSchema(path: string): Promise<SchemaInspectionReport> {
	const snapshot = parseSchemaSnapshot(await readFile(path, 'utf8'));
	return app().db.inspectSchema(snapshot);
}
