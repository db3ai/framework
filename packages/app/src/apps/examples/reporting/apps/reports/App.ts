import { SubApp } from '@db3.ai/app/apps';
import type Exports from './services/exports/contract';
import { ExportService } from './services/exports/ExportService';

/** Build the feature's services once and expose their contracts to callers. */
export default class Reports extends SubApp {
	readonly exports: Exports = new ExportService(500);
}
