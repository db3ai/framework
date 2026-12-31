import type Exports from './contract';

/** Apply the same download limit to requests from screens and tools. */
export class ExportService implements Exports {
	/** Set the maximum number of rows to serve in a single request. */
	constructor(private readonly downloadLimit: number) {
		if (!Number.isSafeInteger(downloadLimit) || downloadLimit < 1) throw new Error('Invalid download limit.');
	}

	/** Larger exports need a worker. The caller is responsible for dispatch. */
	plan(rows: number): 'download' | 'queue' {
		if (!Number.isSafeInteger(rows) || rows < 0) throw new Error('Expected a non-negative row count.');
		return rows <= this.downloadLimit ? 'download' : 'queue';
	}
}
